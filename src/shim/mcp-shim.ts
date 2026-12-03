/**
 * coagent MCP shim: a thin stdio MCP server that Claude/Codex/Antigravity spawn per session.
 * It observes who is calling (never trusting the model for that) and forwards each tool call to the broker.
 *   - Antigravity: every tools/call carries _meta["antigravity.google/conversation_id"].
 *   - Claude: the MCP process inherits CLAUDE_CODE_SESSION_ID.
 *   - Codex: the MCP env is scrubbed, but every tools/call carries _meta["x-codex-turn-metadata"].thread_id.
 * Two calls stay open the way a native subagent call does: wait_for_agents (polls the broker until the workers
 * are done) and, for Claude leads, submit_plan/request_merge (asks the user inline via MCP elicitation).
 */
import fs from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import type { Caller, ToolName, ToolResponse } from '../shared/protocol.js';
import { RUNTIME_FILE } from '../broker/paths.js';
import { PROTOCOL_VERSION, VERSION } from '../shared/version.js';

const POLL_MS = 2500;
const WAIT_LIMIT_MS = 30 * 60 * 1000;
const GATE_LIMIT_MS = 100 * 60 * 1000;
const HEARTBEAT_MS = 60 * 1000;
const RETRY_INITIAL_MS = 500;
const RETRY_MAX_MS = 5000;
const DEFAULT_BROKER_RETRY_LIMIT_MS = 60 * 1000;

const configuredRetryLimit = Number(process.env.COAGENT_BROKER_RETRY_MS);
export const BROKER_RETRY_LIMIT_MS = Number.isFinite(configuredRetryLimit) && configuredRetryLimit >= 0
  ? configuredRetryLimit
  : DEFAULT_BROKER_RETRY_LIMIT_MS;

type Extra = {
  _meta?: Record<string, unknown>;
  signal: AbortSignal;
  sendNotification: (n: { method: 'notifications/progress'; params: Record<string, unknown> }) => Promise<void>;
};

interface CallOptions {
  runtimeFile?: string;
  retryLimitMs?: number;
  retryInitialMs?: number;
  retryMaxMs?: number;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  onRetry?: (message: string, elapsedMs: number) => void | Promise<void>;
}

export function protocolMismatch(protocol: number | undefined): string | null {
  const actual = protocol ?? PROTOCOL_VERSION; // pre-versioning runtimes speak protocol 1
  return actual === PROTOCOL_VERSION ? null
    : `CoAgent protocol mismatch: shim uses ${PROTOCOL_VERSION}, broker runtime uses ${actual}. Restart this session to update the coagent tools.`;
}

export function callerFrom(env: NodeJS.ProcessEnv, meta: Record<string, unknown> | undefined, cwd: string): Caller {
  // Antigravity passes its parent's environment through to MCP, so its metadata must beat a leaked Claude id.
  const conversation = meta?.['antigravity.google/conversation_id'];
  if (typeof conversation === 'string' && conversation) {
    return { provider: 'antigravity', providerSessionId: conversation, cwd };
  }
  // Codex metadata is per request, so it also wins over an env var leaked from an outer Claude session.
  const turn = (meta?.['x-codex-turn-metadata'] ?? {}) as Record<string, unknown>;
  const thread = turn.thread_id ?? turn.session_id ?? meta?.threadId;
  if (typeof thread === 'string' && thread) {
    return { provider: 'codex', providerSessionId: thread, cwd: typeof turn.cwd === 'string' ? turn.cwd : cwd };
  }
  if (env.CLAUDE_CODE_SESSION_ID) {
    return { provider: 'claude', providerSessionId: env.CLAUDE_CODE_SESSION_ID, cwd: env.CLAUDE_PROJECT_DIR ?? cwd };
  }
  return { provider: null, providerSessionId: null, cwd };
}

type RuntimeInfo = { port: number; token: string; protocol?: number; instance?: string };

function readRuntime(file: string): RuntimeInfo | null {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<RuntimeInfo>;
    return Number.isInteger(value.port) && value.port! > 0 && value.port! <= 65535 && typeof value.token === 'string' && value.token
      ? value as RuntimeInfo
      : null;
  } catch { return null; }
}

/** Only connection-establishment failures are safe to repeat for non-idempotent tools. */
export function retryableConnectError(error: unknown): boolean {
  const cause = error && typeof error === 'object' && 'cause' in error ? (error as { cause?: unknown }).cause : error;
  const code = cause && typeof cause === 'object' && 'code' in cause ? String((cause as { code?: unknown }).code) : '';
  return new Set([
    'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL',
    'UND_ERR_CONNECT_TIMEOUT',
  ]).has(code);
}

const aborted = (signal?: AbortSignal) => signal?.aborted === true;
const abortText = (): ToolResponse => ({ ok: false, text: 'CoAgent broker call cancelled.' });

async function retryDelay(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (aborted(signal)) return false;
  return new Promise((resolve) => {
    const done = (value: boolean) => { signal?.removeEventListener('abort', onAbort); resolve(value); };
    const timer = setTimeout(() => done(true), ms);
    const onAbort = () => { clearTimeout(timer); done(false); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function waitedMessage(elapsedMs: number, reason: string): ToolResponse {
  const seconds = Math.max(0, elapsedMs / 1000);
  const waited = seconds >= 10 ? seconds.toFixed(0) : seconds.toFixed(1).replace(/\.0$/, '');
  const enableHint = reason === 'runtime file is missing or invalid'
    ? ' Enable the CoAgent plugin in CloudCLI if it is disabled.'
    : '';
  return {
    ok: false,
    text: `CoAgent broker unavailable after waiting ${waited} s (${reason}).${enableHint} Open the CoAgent tab to respawn the broker, then try again.`,
  };
}

/** Forward one tool call, re-reading runtime.json while a restarting broker is not yet reachable. */
export async function call(
  tool: ToolName, args: Record<string, unknown>, caller: Caller, options: CallOptions = {},
): Promise<ToolResponse> {
  const runtimeFile = options.runtimeFile ?? RUNTIME_FILE;
  const retryLimitMs = options.retryLimitMs ?? BROKER_RETRY_LIMIT_MS;
  const initialMs = options.retryInitialMs ?? RETRY_INITIAL_MS;
  const maxMs = options.retryMaxMs ?? RETRY_MAX_MS;
  const fetchFn = options.fetchFn ?? fetch;
  const started = Date.now();
  let delayMs = initialMs;
  let lastReason = 'runtime file is missing or invalid';

  for (;;) {
    if (aborted(options.signal)) return abortText();
    const rt = readRuntime(runtimeFile);
    if (rt) {
      const mismatch = protocolMismatch(rt.protocol);
      if (mismatch) return { ok: false, text: mismatch };
      let res: Response | null = null;
      try {
        res = await fetchFn(`http://127.0.0.1:${rt.port}/mcp/tool`, {
          method: 'POST', signal: options.signal,
          headers: { 'content-type': 'application/json', 'x-coagent-token': rt.token, 'x-coagent-protocol': String(PROTOCOL_VERSION) },
          body: JSON.stringify({ tool, args, caller }),
        });
      } catch (error) {
        if (aborted(options.signal) || (error instanceof Error && error.name === 'AbortError')) return abortText();
        if (!retryableConnectError(error)) {
          return { ok: false, text: `CoAgent broker connection failed and was not retried because delivery may have begun: ${(error as Error).message}` };
        }
        lastReason = `connection failed: ${(error as Error).message}`;
      }
      if (res) {
        if (res.status === 401 || res.status === 403) {
          // The runtime file can briefly describe the old broker. Authentication fails before tool dispatch.
          lastReason = `broker rejected stale credentials (${res.status})`;
        } else {
          try {
            const body = (await res.json()) as ToolResponse | { error: string };
            return 'text' in body ? body : { ok: false, text: `broker error: ${body.error}` };
          } catch (error) {
            // A response proves the request reached the broker, so repeating it could duplicate a mutation.
            return { ok: false, text: `CoAgent broker returned an invalid response: ${(error as Error).message}` };
          }
        }
      }
    }

    const elapsed = Date.now() - started;
    if (elapsed >= retryLimitMs) return waitedMessage(elapsed, lastReason);
    await options.onRetry?.(lastReason, elapsed);
    const waitMs = Math.min(delayMs, maxMs, retryLimitMs - elapsed);
    if (!await retryDelay(waitMs, options.signal)) return abortText();
    delayMs = Math.min(maxMs, Math.max(initialMs, delayMs * 2));
  }
}

const reply = (r: Pick<ToolResponse, 'ok' | 'text'>) => ({ content: [{ type: 'text' as const, text: r.text }], isError: !r.ok });
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
  const t = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});

interface ProgressState { token: unknown; value: number }

function createProgressState(extra: Extra): ProgressState {
  return { token: extra._meta?.progressToken, value: 0 };
}

async function sendProgress(extra: Extra, state: ProgressState, message: string) {
  if (state.token === undefined) return;
  await extra.sendNotification({
    method: 'notifications/progress',
    params: { progressToken: state.token, progress: ++state.value, message },
  }).catch(() => undefined);
}

function callOptions(
  extra: Extra, progress: ProgressState, signal: AbortSignal = extra.signal, overrides: CallOptions = {},
): CallOptions {
  return {
    ...overrides,
    signal,
    onRetry: progress.token === undefined ? undefined : (reason, elapsedMs) => sendProgress(extra, progress,
      `Waiting for the CoAgent broker to restart (${Math.round(elapsedMs / 1000)} s): ${reason}`),
  };
}

/** Keeps the call open while the broker says `pending`, reporting progress (which also keeps idle timeouts away). */
export async function pollUntilDone(
  tool: ToolName, args: Record<string, unknown>, caller: Caller, extra: Extra, limitMs: number, signal: AbortSignal = extra.signal,
  progress: ProgressState = createProgressState(extra), testing: { pollMs?: number; callOptions?: CallOptions } = {},
) {
  const started = Date.now();
  let lastProgress = '';
  let lastSent = 0;
  for (;;) {
    const res = await call(tool, args, caller, callOptions(extra, progress, signal, testing.callOptions));
    if (!res.pending || signal.aborted) return res;
    if (Date.now() - started > limitMs) {
      return call(tool, { ...args, give_up: true }, caller, callOptions(extra, progress, signal, testing.callOptions));
    }
    const now = Date.now();
    if (progress.token !== undefined && (res.progress !== lastProgress || now - lastSent > HEARTBEAT_MS)) {
      lastProgress = res.progress ?? '';
      lastSent = now;
      await sendProgress(extra, progress, res.progress ?? res.text);
    }
    await sleep(testing.pollMs ?? POLL_MS, signal);
  }
}

const DECISION_SCHEMA = {
  type: 'object' as const,
  properties: {
    decision: { type: 'string' as const, title: 'Decision', enum: ['approve', 'reject'], enumNames: ['Approve', 'Reject'] },
    comment: { type: 'string' as const, title: 'Comment for the lead (optional)' },
  },
  required: ['decision'],
};

/**
 * Asks the user inside the lead's own chat (MCP elicitation), while also watching the broker so a decision made in
 * the CoAgent tab wins too. Falls back to the asynchronous gate when the client cannot show the form.
 */
async function decideInline(server: McpServer, opened: ToolResponse, caller: Caller, extra: Extra, progress: ProgressState) {
  const gate = opened.gate!;
  const files = gate.snapshot?.files ?? [];
  const fileSummary = files.length ? `\n\nFiles (${files.length}):\n${files.slice(0, 30).map((f) => {
    const counts = f.binary ? 'binary' : `+${f.additions ?? 0} -${f.deletions ?? 0}`;
    return `- ${f.status} ${f.oldPath ? `${f.oldPath} -> ` : ''}${f.path} (${counts})`;
  }).join('\n')}${files.length > 30 ? `\n- … and ${files.length - 30} more` : ''}\n\nFull diff in the CoAgent tab.` : '';
  // On promotion the broker prepends the lead protocol; keep it in whatever we return.
  const sep = '\n\n---\n\n';
  const prefix = opened.text.includes(sep) ? `${opened.text.split(sep)[0]}${sep}` : '';
  const formAbort = new AbortController();
  const watchAbort = new AbortController();
  extra.signal.addEventListener('abort', () => { formAbort.abort(); watchAbort.abort(); }, { once: true });

  const form = server.server.elicitInput(
    { message: `${gate.title}\n\n${gate.body}${fileSummary}`, requestedSchema: DECISION_SCHEMA },
    { signal: formAbort.signal, timeout: GATE_LIMIT_MS },
  ).then((r) => ({ from: 'form' as const, r }), () => ({ from: 'form' as const, r: null }));
  const watch = pollUntilDone('gate_wait', { gate: gate.id }, caller, extra, GATE_LIMIT_MS, watchAbort.signal, progress)
    .then((r) => ({ from: 'tab' as const, r }));

  const first = await Promise.race([form, watch]);
  watchAbort.abort(); // stop polling (and holding the lead's inbox) whichever way it went
  if (first.from === 'tab') {
    formAbort.abort(); // retract the form: decided in the tab (or we stopped waiting)
    // Still pending only when the wait hit its limit: leave the gate open in the tab.
    return reply(first.r.pending ? { ok: true, text: opened.text } : { ok: first.r.ok, text: prefix + first.r.text });
  }
  const answer = first.r;
  if (!answer || answer.action !== 'accept') {
    // Declined, dismissed, or the client cannot show forms (e.g. an unattended run): keep the gate open in the tab.
    return reply({ ok: true, text: opened.text });
  }
  const content = (answer.content ?? {}) as Record<string, unknown>;
  const decided = await call('gate_decide', {
    gate: gate.id, approve: content.decision === 'approve', comment: typeof content.comment === 'string' ? content.comment : '',
  }, caller, callOptions(extra, progress));
  return reply({ ok: decided.ok, text: prefix + decided.text });
}

const agentId = z.string().optional()
  .describe('Your coagent agent id, if your first message gave you one. Omit if you are the lead or were never given one.');

const TOOLS: { name: ToolName; description: string; shape: z.ZodRawShape }[] = [
  {
    name: 'list_templates',
    description: 'List visible plan templates, including their source and role steps, without starting a run. Repository templates override user and built-in templates.',
    shape: {},
  },
  {
    name: 'submit_plan',
    description: 'Start (or continue) leading a coagent multi-agent run: submit your plan for the user to approve. '
      + 'Calling this makes the current session the LEAD and returns the lead protocol. Use it when the user asks you to '
      + 'delegate work to sub-agents / workers. The user may approve right here; otherwise end your turn and wait.',
    shape: {
      template: z.string().optional().describe('Plan template name from list_templates.'),
      plan: z.string().optional().describe('Sub-tasks, roles, order and verification. Optional when template supplies the complete plan.'),
      auto_review: z.boolean().optional().describe('Automatically review every writer after report_result.'),
      max_rounds: z.number().int().positive().optional().describe('Automatic review cap (default 3).'),
      merge_strategy: z.enum(['local', 'pull_request']).optional().describe('Run merge strategy; local is the default.'),
      provider_caps: z.object({ claude: z.number().int().nonnegative().optional(), codex: z.number().int().nonnegative().optional(), antigravity: z.number().int().nonnegative().optional() }).optional()
        .describe('Per-provider concurrent working-worker caps; omitted providers use the global default.'),
      auto_handoff_after_minutes: z.number().positive().nullable().optional().describe('Auto-handoff usage-limited paused workers after this many minutes; null/off by default.'),
      budget_tokens: z.number().int().positive().nullable().optional().describe('Soft run budget in reliably summable tokens; null disables it.'),
      continue_from: z.string().optional().describe('End this run and create its next phase. Only that run\'s lead may call it.'),
      carry_over: z.array(z.string()).optional().describe('Paused workers or unmerged writers with worktrees to move into the new phase.'),
    },
  },
  {
    name: 'archive_run',
    description: 'LEAD ONLY: archive an ended run, safely clean merged work, and persist its Markdown report. Defaults to the lead\'s last ended run. Pass archived:false to restore list visibility (cleanup is not undone).',
    shape: { run_id: z.string().optional(), archived: z.boolean().optional() },
  },
  {
    name: 'get_run_report',
    description: 'LEAD ONLY: return the persisted Markdown report, or generate one on demand for an ended run. Defaults to the lead\'s last ended run.',
    shape: { run_id: z.string().optional() },
  },
  {
    name: 'spawn_agent',
    description: 'LEAD ONLY, after plan approval: start a worker agent in its own CloudCLI session. '
      + 'Writing roles (coder, tester, custom) get a dedicated git worktree+branch; planner/reviewer are read-only.',
    shape: {
      role: z.string().describe('planner | coder | reviewer | tester | custom role name'),
      task: z.string().describe('Self-contained task: goal, relevant files, constraints, definition of done.'),
      provider: z.enum(['claude', 'codex', 'antigravity']).optional().describe('Defaults per role (writer and reviewer differ).'),
      model: z.string().optional().describe('Provider model identifier for this worker.'),
      permissionMode: z.enum(['bypassPermissions', 'default', 'acceptEdits', 'plan']).optional()
        .describe('Provider permission mode for this worker.'),
      effort: z.string().optional().describe('Provider reasoning effort for this worker.'),
      auto_review: z.boolean().optional().describe('Automatically request review after each report_result.'),
      max_rounds: z.number().int().positive().optional().describe('Automatic review cap (default 3).'),
    },
  },
  {
    name: 'wait_for_agents',
    description: 'LEAD ONLY: block until workers finish and get their results in one go, like waiting on subagents. '
      + 'mode "all" (default) returns when every targeted worker is done — use it for independent parallel tasks. '
      + 'mode "any" returns as soon as one worker reports — use it when later steps depend on earlier results or you '
      + 'want to send rework early. Always returns early on a failure, a worker pausing on a usage limit, a worker '
      + 'question, a user message or a gate decision. If it says workers are still working (or paused: they resume by '
      + 'themselves), call it again.',
    shape: {
      agents: z.array(z.string()).optional().describe('Worker ids to wait for; default: every active worker.'),
      mode: z.enum(['all', 'any']).optional(),
    },
  },
  {
    name: 'send_message',
    description: 'Send a message to another agent in your run ("lead" addresses the lead). Delivered when it is idle.',
    shape: { to: z.string(), body: z.string(), agent_id: agentId },
  },
  {
    name: 'read_inbox',
    description: 'Fetch messages addressed to you that have not been delivered yet.',
    shape: { agent_id: agentId },
  },
  {
    name: 'report_result',
    description: 'WORKERS: report a concise summary (at most 1000 characters) plus optional full details, files, '
      + 'verification and open issues. Ordinary lead delivery contains only the compact fields; full text is available '
      + 'through get_result. Then end your turn.',
    shape: {
      summary: z.string(), details: z.string().optional(), files: z.array(z.string()).optional(),
      verification: z.string().optional(), open_issues: z.string().optional(), agent_id: agentId,
    },
  },
  {
    name: 'get_result',
    description: 'LEAD ONLY: fetch a worker result in full on demand. Defaults to the details/full-text part.',
    shape: {
      worker: z.string().describe('Worker agent id'),
      part: z.enum(['details', 'summary', 'files', 'verification', 'open_issues']).optional(),
    },
  },
  {
    name: 'request_review',
    description: 'LEAD ONLY: snapshot a reported writer and start a structured review round, normally on the other provider.',
    shape: {
      worker: z.string().describe('Reported writer agent id'), focus: z.string().optional(),
      provider: z.enum(['claude', 'codex', 'antigravity']).optional().describe('Override the default other-provider reviewer.'),
    },
  },
  {
    name: 'report_review',
    description: 'REVIEWERS created by request_review: submit a pass/block verdict and structured findings. The reviewer is auto-ended.',
    shape: {
      verdict: z.enum(['pass', 'block']),
      findings: z.array(z.object({
        severity: z.string(), file: z.string(), line: z.number().int().positive().optional(), problem: z.string(), fix: z.string(),
      })),
      agent_id: agentId,
    },
  },
  {
    name: 'request_merge',
    description: "LEAD ONLY: ask the user to approve merging a worker's branch into your checked-out branch. "
      + 'The user may decide right here; otherwise end your turn and wait.',
    shape: {
      worker: z.string().describe('Worker agent id'), note: z.string().optional(), skip_review: z.boolean().optional(),
      reason: z.string().optional().describe('Required when skip_review is true; recorded in the merge gate.'),
      merge_strategy: z.enum(['local', 'pull_request']).optional().describe('Override this request only.'),
    },
  },
  {
    name: 'pr_status',
    description: 'LEAD ONLY: refresh CI checks and mergeable/merged state for a published pull request. A remotely merged PR marks the worker merged and cleans its worktree.',
    shape: { worker: z.string().describe('Worker agent id') },
  },
  {
    name: 'end_agent',
    description: 'LEAD ONLY: end a worker you no longer need (e.g. a finished reviewer, an abandoned or interrupted '
      + 'coder). It stops receiving messages and frees its worker slot; a pending merge request for it is rejected. '
      + 'Its unmerged worktree is kept unless remove_worktree is true; its branch is always kept.',
    shape: {
      worker: z.string().describe('Worker agent id'),
      remove_worktree: z.boolean().optional().describe('Also delete its unmerged worktree (default false).'),
    },
  },
  {
    name: 'handoff_agent',
    description: 'LEAD ONLY: move a stopped worker (paused by a usage limit, failed, or interrupted) to a NEW worker of the '
      + 'same role on another provider. A writer\'s new worktree starts at the old branch HEAD with its uncommitted and '
      + 'untracked changes carried over (verified); the new worker gets the original task, recent activity, last '
      + 'result/error, undelivered messages and your note. The old worker ends (worktree and branch kept, slot freed, '
      + 'pending merge request rejected). Refused while the worker is running a turn, when CloudCLI cannot confirm its '
      + 'session is idle, or when a submodule holds work that cannot be carried over.',
    shape: {
      worker: z.string().describe('Worker agent id to hand off'),
      provider: z.enum(['claude', 'codex', 'antigravity']).describe('Provider for the new worker (usually another one)'),
      model: z.string().optional().describe('Provider model identifier for the replacement worker.'),
      permissionMode: z.enum(['bypassPermissions', 'default', 'acceptEdits', 'plan']).optional()
        .describe('Provider permission mode for the replacement worker.'),
      effort: z.string().optional().describe('Provider reasoning effort for the replacement worker.'),
      note: z.string().optional().describe('Anything the new worker should know, e.g. review feedback to address.'),
    },
  },
  {
    name: 'list_agents',
    description: 'List the lead and active/reworkable agents in your run with role, provider, status and working '
      + 'directory. Finished merged/ended agents are hidden by default.',
    shape: { include_finished: z.boolean().optional().describe('Include merged and ended agents (default false).'), agent_id: agentId },
  },
];

async function main() {
  const server = new McpServer({ name: 'coagent', version: VERSION });
  for (const t of TOOLS) {
    server.registerTool(t.name, { description: t.description, inputSchema: t.shape }, async (rawArgs, rawExtra) => {
      const extra = rawExtra as unknown as Extra;
      const args = rawArgs as Record<string, unknown>;
      const caller = callerFrom(process.env, extra._meta, process.cwd());
      const progress = createProgressState(extra);

      if (t.name === 'wait_for_agents') {
        return reply(await pollUntilDone(t.name, args, caller, extra, WAIT_LIMIT_MS, extra.signal, progress));
      }

      const res = await call(t.name, args, caller, callOptions(extra, progress));
      // Inline approval only for Claude: CloudCLI bridges Claude's elicitation to the chat, not Codex's.
      const canAsk = !!server.server.getClientCapabilities()?.elicitation && caller.provider === 'claude';
      if (res.ok && res.gate && canAsk) return decideInline(server, res, caller, extra, progress);
      return reply(res);
    });
  }
  await server.connect(new StdioServerTransport());
}

if (!process.env.VITEST) void main();

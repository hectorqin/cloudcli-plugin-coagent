/**
 * Chat cards for coagent tool calls, drawn by CloudCLI's plugin tool-renderer slot (`renderTool`).
 * spawn_agent / wait_for_agents read like native subagent calls: one row per worker with live status and activity.
 */
import type { AgentDTO, GateDTO, RunDetailDTO, StateDTO } from '../shared/protocol.js';
import { mountDiff } from './diffView.js';
import { CTX_CAVEAT, cardUsageText } from './usage.js';
import { cleanupTarget, recordedCleanupFailure, recordedCleanupStatus } from './workspaceCleanup.js';
import { utcClock } from './clock.js';

export interface ToolContext {
  toolName: string;
  toolId: string | null;
  toolInput: unknown;
  toolResult: { content: unknown; isError: boolean } | null;
  status: 'running' | 'completed' | 'error' | 'denied';
  theme: 'dark' | 'light';
  project: { name: string; path: string } | null;
  sessionId: string | null;
}
export interface ToolHost {
  rpc(method: string, path: string, body?: unknown): Promise<unknown>;
  openSession(sessionId: string): void;
  archiveProject?(projectPath: string): Promise<{ ok: true } | { ok: false; error: unknown }>;
  deleteProject?(projectPath: string): Promise<unknown>;
  archiveSession?(sessionId: string): Promise<{ ok: true } | { ok: false; error: unknown }>;
  deleteSession?(sessionId: string): Promise<unknown>;
}

const POLL_MS = 2000;
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Tool results arrive as a string or as MCP content blocks. */
export function resultText(result: ToolContext['toolResult']): string {
  const c = result?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b) => (b && typeof b === 'object' && 'text' in b ? String((b as { text: unknown }).text) : '')).join('\n');
  return c == null ? '' : JSON.stringify(c);
}
const input = (ctx: ToolContext) => (ctx.toolInput && typeof ctx.toolInput === 'object' ? ctx.toolInput : {}) as Record<string, unknown>;
const shortName = (toolName: string) => toolName.replace(/^mcp__coagent__/, '');

// One state request per session every POLL_MS, however many cards are on screen.
const cache = new Map<string, { at: number; p: Promise<StateDTO | null> }>();
function loadState(host: ToolHost, sessionId: string | null, force = false): Promise<StateDTO | null> {
  const key = sessionId ?? '';
  const hit = cache.get(key);
  if (!force && hit && Date.now() - hit.at < POLL_MS - 200) return hit.p;
  const p = host.rpc('GET', `state${key ? `?session=${encodeURIComponent(key)}` : ''}`).then((s) => s as StateDTO, () => null);
  cache.set(key, { at: Date.now(), p });
  return p;
}

const CSS = `
.cat{--fg:#1f2328;--muted:#656d76;--line:#d0d7de;--card:#f6f8fa;--accent:#0969da;--ok:#1a7f37;--bad:#cf222e;--warn:#9a6700;
  font:13px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--fg);border:1px solid var(--line);border-radius:8px;background:var(--card);margin:4px 0;overflow:hidden}
.cat.dark{--fg:#e6edf3;--muted:#8d96a0;--line:#30363d;--card:#161b22;--accent:#4493f8;--ok:#3fb950;--bad:#f85149;--warn:#d29922}
.cat *{box-sizing:border-box}
.cat-h{display:flex;gap:8px;align-items:center;padding:6px 10px}
.cat-h .t{font-weight:600}.cat-h .s{color:var(--muted);font-size:12px;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cat-b{display:inline-flex;align-items:center;gap:4px;padding:0 7px;border-radius:999px;border:1px solid var(--line);font-size:11px;line-height:18px;white-space:nowrap}
.cat-b.run{color:var(--warn);border-color:var(--warn)}.cat-b.ok{color:var(--ok);border-color:var(--ok)}.cat-b.bad{color:var(--bad);border-color:var(--bad)}.cat-b.acc{color:var(--accent);border-color:var(--accent)}
.cat-dot{width:7px;height:7px;border-radius:50%;background:currentColor;animation:cat-p 1s infinite}
@keyframes cat-p{50%{opacity:.25}}
.cat-a{border-top:1px solid var(--line);padding:6px 10px}
.cat-a .row{display:flex;gap:8px;align-items:center}
.cat-a b{font-weight:600}.cat-a .m{color:var(--muted);font-size:12px}
.cat .u{color:var(--muted);font-size:11px;white-space:nowrap;font-variant-numeric:tabular-nums}
.cat-act{margin:4px 0 0 2px;padding-left:8px;border-left:2px solid var(--line);font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted)}
.cat-act div{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cat-files{margin-top:5px;border:1px solid var(--line);border-radius:5px;overflow:hidden}.cat-file{display:flex;gap:7px;padding:2px 6px;border-top:1px solid var(--line);font:11px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace}.cat-file:first-child{border-top:0}.cat-file .path{flex:1;min-width:0;overflow-wrap:anywhere}.cat-file .plus{color:var(--ok)}.cat-file .minus{color:var(--bad)}
.cat pre{white-space:pre-wrap;word-break:break-word;margin:4px 0 0;font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;max-height:280px;overflow:auto}
.cat-others>.cat-a{padding-left:0;padding-right:0}.cat-others>.cat-a:last-child{padding-bottom:0}
.cat details>summary{cursor:pointer;color:var(--muted);font-size:12px}
.cat .cad-host{max-height:70vh;overflow:auto}
.cat button{font:inherit;font-size:12px;padding:1px 8px;border-radius:6px;border:1px solid var(--line);background:transparent;color:var(--fg);cursor:pointer;margin-left:auto}
.cat-h button{margin-left:0}
.cat button:hover{border-color:var(--accent);color:var(--accent)}
.cat-unreviewed .row{flex-wrap:wrap}.cat-unreviewed button{margin-left:0}
`;
function ensureStyle() {
  if (document.getElementById('coagent-tool-style')) return;
  const el = document.createElement('style');
  el.id = 'coagent-tool-style';
  el.textContent = CSS;
  document.head.append(el);
}

function statusBadge(a: AgentDTO): string {
  if (a.busy || a.status === 'starting' || a.status === 'running') return '<span class="cat-b run"><span class="cat-dot"></span>working</span>';
  const tone = a.status === 'error' ? 'bad' : a.status === 'reported' || a.status === 'merged' ? 'ok' : a.status === 'lead' ? 'acc'
    : a.status === 'paused' || a.status === 'interrupted' ? 'run' : '';
  return `<span class="cat-b ${tone}">${esc(a.status)}</span>`;
}


/**
 * Resume controls for a stopped worker: a paused one resumes by itself, so it gets "Resume now" (skip the wait) and
 * "Cancel auto-resume"; a failed or interrupted one gets "Resume" (continue in its own session).
 */
export function resumeControls(a: AgentDTO, pending = false): string {
  if (a.role === 'lead' || a.busy) return '';
  const dis = pending ? ' disabled' : '';
  if (a.status === 'paused') {
    return `<span class="m">paused (${esc(a.pauseReason ?? 'provider limit')}) · auto-resume at ${esc(utcClock(a.resumeAt))}</span>`
      + `<button data-resume="${esc(a.id)}"${dis}>Resume now</button><button data-cancel-resume="${esc(a.id)}"${dis}>Cancel auto-resume</button>`;
  }
  if (a.status === 'error' || a.status === 'interrupted') return `<button data-resume="${esc(a.id)}"${dis}>Resume</button>`;
  return '';
}

function callBadge(ctx: ToolContext): string {
  if (ctx.status === 'running') return '<span class="cat-b run"><span class="cat-dot"></span>running</span>';
  if (ctx.status === 'error' || ctx.status === 'denied') return `<span class="cat-b bad">${esc(ctx.status)}</span>`;
  return '<span class="cat-b ok">done</span>';
}

/** Elapsed time of the running turn (or totals) and context use; "—" for anything unknown. */
function usageSpan(a: AgentDTO): string {
  return a.usage ? `<span class="m u" title="${esc(`turn time · context window use\n${CTX_CAVEAT}`)}">${esc(cardUsageText(a.usage))}</span>` : '';
}

function agentRow(a: AgentDTO, opts: { activity: boolean; pending?: boolean; note?: string }): string {
  const acts = opts.activity ? a.activity.slice(-3) : [];
  const resume = resumeControls(a, opts.pending);
  return `<div class="cat-a"><div class="row"><b>${esc(a.id)}</b><span class="m">${esc(a.role)} · ${esc(a.provider)}</span>${statusBadge(a)}${usageSpan(a)}
      ${a.appSessionId ? `<button data-open="${esc(a.appSessionId)}">Open ↗</button>` : ''}</div>
    ${acts.length ? `<div class="cat-act">${acts.map((x) => `<div title="${esc(x.text)}">${esc(x.text)}</div>`).join('')}</div>` : ''}
    ${a.lastError ? `<div class="m" style="color:var(--bad)">${esc(clip(a.lastError, 200))}</div>` : ''}
    ${resume ? `<div class="row cat-resume">${resume}</div>` : ''}${opts.note ? `<div class="m">${esc(opts.note)}</div>` : ''}
    ${a.result ? `<details data-result="${esc(a.id)}"><summary>Result summary</summary><pre>${esc(a.result)}</pre>
      <button data-full-result="${esc(a.id)}">Load full text</button><pre data-result-body></pre></details>` : ''}</div>`;
}

const workersOf = (run: RunDetailDTO) => run.agents.filter((a) => a.role !== 'lead');

/** wait_start windows of the run's lead, oldest first (`end` null = still waiting). */
function waitWindows(run: RunDetailDTO): { agents: string[]; end: number | null }[] {
  if (run.facts) return run.facts.waitWindows;
  const windows: { agents: string[]; end: number | null }[] = [];
  for (const e of run.events) {
    if (e.agentId !== run.run.leadAgentId) continue;
    if (e.type === 'wait_start') {
      windows.push({ agents: Array.isArray(e.data.agents) ? e.data.agents.map(String) : [], end: null });
    } else if (e.type === 'wait_end') {
      const open = windows.findLast((w) => w.end === null);
      if (open) open.end = e.id;
    }
  }
  return windows;
}

/**
 * The targets of a finished wait_for_agents call, from its result text. Current brokers end every finished wait with
 * an authoritative "Waited on: a, b." (or "none") line; that list is used as is (`authoritative`). Older results lack
 * it: then the senders of the delivered messages, the "Still working: …" tail and the time-limit status line are
 * the best guess (only the tail and status line are searched, so a message body cannot add names there).
 */
export function waitResultIds(text: string): { ids: string[]; authoritative: boolean } {
  const tail = text.slice(text.lastIndexOf('\n\n') + 1);
  const waited = tail.match(/^\s*Waited on: ([^\n]*)\.\s*$/);
  const split = (list: string) => list.split(',').map((x) => x.trim()).filter(Boolean);
  if (waited) return { ids: waited[1].trim() === 'none' ? [] : split(waited[1]), authoritative: true };
  const ids = [...text.matchAll(/^### From (\S+) · /gm)].map((m) => m[1]);
  const still = tail.match(/Still working: ([^\n]*?)\.(?:\s|$)/)?.[1];
  if (still) ids.push(...split(still));
  const status = text.startsWith('Stopped waiting') ? text.match(/Status: ([^\n]*?)\.(?:\s|$)/)?.[1] : undefined;
  if (status) ids.push(...status.split(', ').map((x) => x.split(':')[0]));
  return { ids: [...new Set(split(ids.join(',')))], authoritative: false };
}

/**
 * Ids of the workers one wait_for_agents call is about: its explicit `agents`; while running, the targets of the lead's
 * open wait window; once finished, the result's "Waited on" list, else (legacy results) the workers its result names,
 * else the last finished wait window's targets. null = unknown (the card falls back to the run's active workers).
 */
export function waitTargetIds(ctx: ToolContext, run: RunDetailDTO): string[] | null {
  const explicit = Array.isArray(input(ctx).agents) ? (input(ctx).agents as unknown[]).map(String).filter(Boolean) : [];
  if (explicit.length) return explicit;
  const windows = waitWindows(run);
  if (ctx.status === 'running') return windows.findLast((w) => w.end === null)?.agents ?? null;
  const parsed = waitResultIds(resultText(ctx.toolResult));
  if (parsed.authoritative) return parsed.ids;
  const known = new Set(workersOf(run).map((a) => a.id));
  const named = parsed.ids.filter((id) => known.has(id));
  if (named.length) return named;
  return windows.findLast((w) => w.end !== null)?.agents ?? null;
}

/** The workers a call is about, resolved against the run the current session belongs to. */
export function agentsFor(ctx: ToolContext, run: RunDetailDTO | null): AgentDTO[] {
  if (!run) return [];
  const name = shortName(ctx.toolName);
  const text = resultText(ctx.toolResult);
  if (name === 'spawn_agent') {
    const id = text.match(/Spawned (\S+)/)?.[1];
    return run.agents.filter((a) => a.id === id);
  }
  if (name === 'wait_for_agents') {
    const ids = waitTargetIds(ctx, run);
    // Unknown (e.g. the first poll has not been recorded yet): the broker's default, every unfinished worker.
    if (!ids) return workersOf(run).filter((a) => a.busy || (a.status !== 'merged' && a.status !== 'ended'));
    return workersOf(run).filter((a) => ids.includes(a.id));
  }
  if (name === 'request_merge') return run.agents.filter((a) => a.id === input(ctx).worker);
  if (name === 'delegate') {
    const id = delegatedAgentId(text);
    return id ? run.agents.filter((a) => a.id === id) : [];
  }
  if (name === 'request_review') {
    const reviewer = text.match(/Spawned (reviewer-[a-z0-9]+)/)?.[1];
    return run.agents.filter((a) => a.id === input(ctx).worker || a.id === reviewer);
  }
  return [];
}

/** The helper id in a delegate result ("codex·helper-1a2b delegated (…)"), or null while pending/failed. */
export function delegatedAgentId(text: string): string | null {
  return text.match(/[\w-]+·([\w-]+) delegated\b/)?.[1] ?? null;
}

/**
 * Unreviewed ad-hoc merge gate controls for a chat card: the 「未经 agent 审查」 banner, a dirty-lead warning, and
 * Merge now / Review by <provider> first / Reject. Empty for any other gate.
 */
/** Warning for any pending merge gate (reviewed or not) opened while the lead worktree had uncommitted changes. */
export function leadDirtyHtml(gate: GateDTO | undefined): string {
  if (!gate || gate.kind !== 'merge' || gate.leadDirty !== true || gate.status !== 'pending') return '';
  return '<div class="cat-a m cat-dirty" style="color:var(--bad)"><b>⚠ lead 工作区存在未提交改动</b>：合并前请先提交或暂存。</div>';
}

export function unreviewedGateHtml(gate: GateDTO | undefined, pending = false, note = ''): string {
  if (!gate || gate.kind !== 'merge' || gate.unreviewed !== true) return '';
  const dis = pending ? ' disabled' : '';
  const open = gate.status === 'pending';
  return `<div class="cat-a cat-unreviewed" data-unreviewed-gate="${gate.id}"><div class="row"><span class="cat-b bad">未经 agent 审查</span>
    <span class="m">This writer's work was not reviewed by an agent.</span></div>
    ${open ? `<div class="row" style="margin-top:4px"><button data-gate-approve="${gate.id}"${dis}>直接合并</button>
      ${gate.reviewProvider ? `<button data-gate-review="${gate.id}"${dis}>先让 ${esc(gate.reviewProvider)} 审查</button>`
        : `<button data-gate-review="${gate.id}" disabled title="没有可用的审查 provider">先让其他 provider 审查</button><span class="m">无可用审查 provider</span>`}
      <button data-gate-reject="${gate.id}"${dis}>拒绝</button></div>` : ''}
    ${note ? `<div class="m">${esc(note)}</div>` : ''}</div>`;
}

interface CleanupState { pending: boolean; result: string; action?: 'archive' | 'delete' }
interface ResumeState { pending: boolean; result: string }
interface CleanupView {
  archiveProject: boolean; deleteProject: boolean; archiveSession: boolean; deleteSession: boolean;
  state?: (agentId: string) => CleanupState | undefined;
}

function cleanupHtml(worker: AgentDTO | undefined, run: RunDetailDTO | null, cleanup: CleanupView): string {
  if (!worker || !run) return '';
  const target = cleanupTarget(worker, run);
  if (!target) return '';
  const archive = target.kind === 'project' ? cleanup.archiveProject : cleanup.archiveSession;
  const del = target.kind === 'project' ? cleanup.deleteProject : cleanup.deleteSession;
  const state = cleanup.state?.(worker.id);
  const recorded = recordedCleanupStatus(worker, run);
  const failure = recordedCleanupFailure(worker, run);
  const failureAction = failure?.action ?? (state?.result.startsWith('Error:') ? state.action : undefined);
  const retrySupported = failureAction === 'archive' ? archive : failureAction === 'delete' ? del : false;
  const status = recorded === 'deleted' || state?.result === 'Deleted' ? 'deleted'
    : recorded === 'archived' || state?.result === 'Archived' ? 'archived' : null;
  const disabled = state?.pending ? ' disabled' : '';
  const retry = failureAction && retrySupported && status !== 'deleted'
    ? `<button class="${failureAction === 'delete' ? 'danger' : 'primary'}" data-clean="${failureAction}" data-agent="${esc(worker.id)}"${disabled}>Retry</button>` : '';
  const controls = `${retry || (archive && !status ? `<button class="primary" data-clean="archive" data-agent="${esc(worker.id)}"${disabled}>Archive worker session</button>` : '')}
    ${!retry && del && status !== 'deleted' ? `<button class="danger" data-clean="delete" data-agent="${esc(worker.id)}"${disabled}>Delete</button>` : ''}`;
  const hint = !status && !archive && !del ? `<span class="m">Archive it from the sidebar${target.kind === 'project'
    ? ` (the project is under ${esc(run.run.projectPath.split('/').filter(Boolean).at(-1) ?? 'repo')} → worktrees)` : ''}</span>` : '';
  const result = status === 'deleted' ? 'Deleted'
    : state?.result && state.result !== 'Archived' && state.result !== 'Deleted' ? state.result
      : failure ? `Error: ${failure.error}` : status === 'archived' ? 'Archived' : '';
  return `<div class="cat-a"><div class="row">${controls}${hint}${result ? `<span class="m">${esc(result)}</span>` : ''}</div></div>`;
}

export function cardHtml(ctx: ToolContext, state: StateDTO | null, cleanup: CleanupView = {
  archiveProject: false, deleteProject: false, archiveSession: false, deleteSession: false,
}, resumes: Map<string, ResumeState> = new Map(), gateActions: Map<number, ResumeState> = new Map()): string {
  const name = shortName(ctx.toolName);
  const run = state?.current ?? null;
  const args = input(ctx);
  const text = resultText(ctx.toolResult);
  const head = (title: string, sub: string, badge = callBadge(ctx)) =>
    `<div class="cat-h"><span class="t">${esc(title)}</span><span class="s">${esc(sub)}</span>${badge}</div>`;
  const resultBlock = text && ctx.status !== 'running' ? `<div class="cat-a"><details><summary>Tool result</summary><pre>${esc(text)}</pre></details></div>` : '';

  switch (name) {
    case 'spawn_agent': {
      // One compact line: live activity is shown once, by the wait_for_agents card at the bottom of the chat.
      const a = agentsFor(ctx, run)[0];
      const who = a ? `${a.id} · ${a.role} · ${a.provider}` : `${String(args.role ?? '')}${args.provider ? ` · ${String(args.provider)}` : ''}`;
      const open = a?.appSessionId ? `<button data-open="${esc(a.appSessionId)}">Open ↗</button>` : '';
      const resume = a ? resumeControls(a, resumes.get(a.id)?.pending) : '';
      const resumeNote = a ? resumes.get(a.id)?.result : '';
      return `<div class="cat-h"><span class="t">Spawned</span><span class="s">${esc(who)} — ${esc(clip(String(args.task ?? ''), 90))}</span>`
        + `${a ? statusBadge(a) + usageSpan(a) : callBadge(ctx)}${open}</div>`
        + (resume || resumeNote ? `<div class="cat-a"><div class="row cat-resume">${resume}</div>${resumeNote ? `<div class="m">${esc(resumeNote)}</div>` : ''}</div>` : '')
        + (a?.result ? `<div class="cat-a"><details data-result="${esc(a.id)}"><summary>Result summary</summary><pre>${esc(a.result)}</pre>
          <button data-full-result="${esc(a.id)}">Load full text</button><pre data-result-body></pre></details></div>` : '')
        + (a ? '' : resultBlock);
    }
    case 'wait_for_agents': {
      const agents = agentsFor(ctx, run);
      const others = run ? workersOf(run).filter((a) => !agents.includes(a)) : [];
      const mode = args.mode === 'any' ? 'first result' : 'all results';
      const working = agents.filter((a) => a.busy || a.status === 'starting' || a.status === 'running').length;
      const sub = ctx.status === 'running' ? `waiting for ${mode} · ${working} working` : `waited for ${mode}`;
      const rest = others.length ? `<div class="cat-a"><details class="cat-others"><summary>${others.length} other agent${others.length === 1 ? '' : 's'} in this run</summary>`
        + `${others.map((a) => agentRow(a, { activity: false })).join('')}</details></div>` : '';
      return head('Waiting on agents', sub) + agents.map((a) => agentRow(a, {
        activity: ctx.status === 'running', pending: resumes.get(a.id)?.pending, note: resumes.get(a.id)?.result,
      }) + cleanupHtml(a, run, cleanup)).join('') + rest + resultBlock;
    }
    case 'submit_plan':
    case 'request_merge': {
      const gateId = Number(text.match(/gate #(\d+)/)?.[1] ?? NaN);
      const kind = name === 'submit_plan' ? 'plan' : 'merge';
      const gate = run?.gates.find((g) => g.id === gateId)
        ?? [...(run?.gates ?? [])].reverse().find((g) => g.kind === kind && (kind === 'plan' || g.subjectAgent === args.worker));
      const st = gate?.status ?? (ctx.status === 'running' ? 'pending' : 'unknown');
      const badge = `<span class="cat-b ${st === 'approved' ? 'ok' : st === 'rejected' || st === 'expired' || st === 'failed' ? 'bad' : 'run'}">${st === 'pending' ? '<span class="cat-dot"></span>' : ''}${esc(st)}</span>`;
      const title = kind === 'plan' ? 'Plan approval' : `Merge approval · ${String(args.worker ?? '')}`;
      const body = String(kind === 'plan' ? args.plan ?? '' : args.note ?? gate?.payload ?? '');
      const hint = st === 'pending' ? '<div class="cat-a m">Waiting for you: answer the form below, or in the CoAgent tab.</div>' : '';
      const rounds = gate?.snapshot?.reviews?.map((r) => `<div class="m">round ${r.round} · ${esc(r.verdict ?? r.status)} · ${esc(r.provider)}</div>${r.findings.map((f) => `<div class="m">[${esc(f.severity)}] ${esc(f.file)}${f.line ? `:${f.line}` : ''}: ${esc(f.problem)} — ${esc(f.fix)}</div>`).join('')}`).join('') ?? '';
      const review = kind === 'merge' && gate?.snapshot ? `<div class="cat-a"><div class="m">Reviewed commit ${esc(gate.snapshot.workerHead.slice(0, 10))}</div>${rounds}${gate.snapshot.skipReviewReason ? `<div class="m">Review skipped: ${esc(gate.snapshot.skipReviewReason)}</div>` : ''}
        <div class="cat-files">${gate.snapshot.files.map((f) => `<div class="cat-file"><span>${esc(f.status)}</span><span class="path">${f.oldPath ? `${esc(f.oldPath)} → ` : ''}${esc(f.path)}</span>${f.binary
          ? '<span>binary</span>' : `<span class="plus">+${f.additions ?? 0}</span><span class="minus">-${f.deletions ?? 0}</span>`}</div>`).join('')}</div>
        <details data-diff="${gate.id}"><summary>View diff${gate.snapshot.diffTruncated ? ' (truncated at 200 KB)' : ''}</summary></details></div>` : '';
      const unreviewed = kind === 'merge' ? unreviewedGateHtml(gate, gate ? gateActions.get(gate.id)?.pending : false,
        gate ? gateActions.get(gate.id)?.result : '') : '';
      return head(title, gate?.comment ? `comment: ${gate.comment}` : '', badge)
        + `<div class="cat-a"><details ${st === 'pending' ? 'open' : ''}><summary>${kind === 'plan' ? 'Plan' : 'Note'}</summary><pre>${esc(body)}</pre></details></div>`
        + unreviewed + (kind === 'merge' ? leadDirtyHtml(gate) : '') + review + hint + (kind === 'merge' && st === 'approved'
          ? cleanupHtml(run?.agents.find((a) => a.id === gate?.subjectAgent), run, cleanup) : '') + resultBlock;
    }
    case 'delegate': {
      const a = agentsFor(ctx, run)[0];
      const provider = a?.provider ?? (typeof args.provider === 'string' ? args.provider : '');
      const role = a?.role ?? (typeof args.role === 'string' && args.role ? args.role : args.write === true ? 'coder' : 'helper');
      const writable = a ? a.writable === true : args.write === true || ['coder', 'tester'].includes(String(role));
      const sub = `${provider ? `${provider} · ` : ''}${role} · ${writable ? '可写' : '只读'} — ${clip(String(args.task ?? a?.task ?? ''), 90)}`;
      const silent = (a?.resultDeliveryPolicy ?? args.notify) === 'none';
      const budget = !a && /budget_pending/.test(text) ? '<div class="cat-a m">Over budget: approve the budget gate (form below or CoAgent tab) to start it.</div>' : '';
      return head('委派', sub, a ? statusBadge(a) : callBadge(ctx))
        + (a ? agentRow(a, { activity: a.busy || a.status === 'running' || a.status === 'starting',
          pending: resumes.get(a.id)?.pending, note: resumes.get(a.id)?.result }) : '')
        + (silent ? '<div class="cat-a m">notify: none — 结果不会自动送达 lead（静默）</div>' : '')
        + (a?.unmergedWarning ? '<div class="cat-a m" style="color:var(--warn)">⚠ 待合并或放弃：已汇报但尚未合并。</div>' : '')
        + budget + resultBlock;
    }
    case 'send_message':
      return head('Message', `→ ${String(args.to ?? '')}: ${clip(String(args.body ?? ''), 120)}`) + resultBlock;
    case 'report_result':
      return head('Report to lead', clip(String(args.summary ?? ''), 140)) + resultBlock;
    default:
      return head(name.replace(/_/g, ' '), '') + resultBlock;
  }
}

export function renderTool(container: HTMLElement, initial: ToolContext, host: ToolHost) {
  ensureStyle();
  let ctx = initial;
  let state: StateDTO | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let alive = true;
  const cleanups = new Map<string, CleanupState>();
  const resumes = new Map<string, ResumeState>();
  const gateActions = new Map<number, ResumeState>();
  const root = document.createElement('div');
  root.className = 'cat';
  container.append(root);

  const openDetails = () => new Set([...root.querySelectorAll('details')].map((d, i) => (d.open ? i : -1)).filter((i) => i >= 0));
  function draw() {
    const keep = openDetails();
    root.classList.toggle('dark', ctx.theme === 'dark');
    root.innerHTML = cardHtml(ctx, state, {
      archiveProject: typeof host.archiveProject === 'function', deleteProject: typeof host.deleteProject === 'function',
      archiveSession: typeof host.archiveSession === 'function', deleteSession: typeof host.deleteSession === 'function',
      state: (id) => cleanups.get(id),
    }, resumes, gateActions);
    root.querySelectorAll('details').forEach((d, i) => { if (keep.has(i)) d.open = true; });
  }
  const live = () => ctx.status === 'running'
    || agentsFor(ctx, state?.current ?? null).some((a) => a.busy || a.status === 'starting' || a.status === 'running' || a.status === 'paused');
  async function refresh(force = false) {
    clearTimeout(timer);
    state = await loadState(host, ctx.sessionId, force);
    if (!alive) return;
    draw();
    if (live()) timer = setTimeout(() => { void refresh(); }, POLL_MS);
  }
  root.addEventListener('click', (ev) => {
    const full = (ev.target as Element).closest<HTMLButtonElement>('[data-full-result]');
    if (full) {
      const details = full.closest<HTMLDetailsElement>('details[data-result]');
      full.disabled = true;
      void host.rpc('GET', `agents/${encodeURIComponent(full.dataset.fullResult!)}/result`).then((value) => {
        const result = value as { details?: unknown; summary?: unknown };
        const body = details?.querySelector<HTMLElement>('[data-result-body]');
        if (body) body.textContent = String(result.details ?? result.summary ?? '(none)');
        full.remove();
      }, (e) => { full.disabled = false; full.textContent = `Error: ${(e as Error).message}`; });
      return;
    }
    const gateBtn = (ev.target as Element).closest<HTMLButtonElement>('[data-gate-approve],[data-gate-reject],[data-gate-review]');
    if (gateBtn) {
      const ds = gateBtn.dataset;
      const id = Number(ds.gateApprove ?? ds.gateReject ?? ds.gateReview);
      if (!Number.isInteger(id) || gateActions.get(id)?.pending) return;
      gateActions.set(id, { pending: true, result: '' });
      draw();
      void Promise.resolve().then(() => (ds.gateReview !== undefined ? host.rpc('POST', `gates/${id}/review`, {})
        : host.rpc('POST', `gates/${id}`, { approve: ds.gateApprove !== undefined })))
        .then((r) => { gateActions.set(id, { pending: false, result: String((r as { text?: unknown })?.text ?? (ds.gateReview !== undefined ? 'Sent for review' : 'Done')) }); },
          (e) => { gateActions.set(id, { pending: false, result: `Error: ${(e as Error).message}` }); })
        .finally(() => { void refresh(true); });
      return;
    }
    const btn = (ev.target as Element).closest<HTMLElement>('[data-open]');
    if (btn) host.openSession(btn.dataset.open!);
    const resumeBtn = (ev.target as Element).closest<HTMLButtonElement>('[data-resume],[data-cancel-resume]');
    if (resumeBtn) {
      const id = resumeBtn.dataset.resume ?? resumeBtn.dataset.cancelResume!;
      const cancel = resumeBtn.dataset.resume === undefined;
      if (resumes.get(id)?.pending) return;
      resumes.set(id, { pending: true, result: '' });
      draw();
      void Promise.resolve().then(() => host.rpc('POST', `agents/${encodeURIComponent(id)}/${cancel ? 'cancel-resume' : 'resume'}`, {}))
        .then((r) => { resumes.set(id, { pending: false, result: String((r as { text?: unknown })?.text ?? (cancel ? 'Auto-resume cancelled' : 'Resumed')) }); },
          (e) => { resumes.set(id, { pending: false, result: `Error: ${(e as Error).message}` }); })
        .finally(() => { void refresh(true); });
      return;
    }
    const clean = (ev.target as Element).closest<HTMLButtonElement>('[data-clean]');
    if (!clean || !state?.current) return;
    const worker = state.current.agents.find((a) => a.id === clean.dataset.agent);
    const target = worker ? cleanupTarget(worker, state.current) : null;
    const cleanup = worker ? cleanups.get(worker.id) ?? { pending: false, result: '' } : null;
    if (!worker || !target || !cleanup || cleanup.pending || cleanup.result === 'Deleted') return;
    const action = clean.dataset.clean as 'archive' | 'delete';
    if (action === 'delete' && !confirm(`Delete worker ${target.kind} ${worker.id} (${target.value})? Its sessions and transcripts will be permanently removed.`)) return;
    cleanup.pending = true;
    cleanup.action = action;
    cleanups.set(worker.id, cleanup);
    draw();
    const recordFailure = (message: string) => host.rpc('POST', `runs/${state!.current!.run.id}/workspaces/event`, {
      agentId: worker.id, type: 'workspace_cleanup_failed', kind: target.kind, target: target.value, action, error: message,
    });
    void Promise.resolve().then(() => action === 'archive'
      ? target.kind === 'project' ? host.archiveProject!(target.value) : host.archiveSession!(target.value)
      : target.kind === 'project' ? host.deleteProject!(target.value) : host.deleteSession!(target.value)).then((result) => {
      if (result && typeof result === 'object' && 'ok' in result && !(result as { ok: boolean }).ok) {
        const message = String((result as { error?: unknown }).error ?? 'cleanup failed');
        cleanup.result = `Error: ${message}`;
        return recordFailure(message).catch(() => undefined);
      } else {
        cleanup.result = action === 'archive' ? 'Archived' : 'Deleted';
        void Promise.resolve().then(() => host.rpc('POST', `runs/${state!.current!.run.id}/workspaces/event`, {
          agentId: worker.id, type: action === 'archive' ? 'workspace_archived' : 'workspace_deleted', kind: target.kind,
        })).catch(() => undefined);
      }
    }, (e) => {
      const message = (e as Error).message;
      cleanup.result = `Error: ${message}`;
      return recordFailure(message).catch(() => undefined);
    }).finally(() => { cleanup.pending = false; draw(); });
  });
  root.addEventListener('toggle', (ev) => {
    const el = ev.target as HTMLDetailsElement;
    if (!el.matches('details[data-diff]') || !el.open || el.dataset.loaded) return;
    el.dataset.loaded = 'true';
    const id = Number(el.dataset.diff);
    const gate = state?.current?.gates.find((g) => g.id === id);
    void mountDiff(el, host.rpc, id, { dark: ctx.theme === 'dark', snapshotFiles: gate?.snapshot?.files })
      .then((ok) => { if (!ok) delete el.dataset.loaded; });
  }, true);

  draw();
  void refresh(true);
  return {
    update(next: ToolContext) {
      const statusChanged = next.status !== ctx.status;
      ctx = next;
      draw();
      if (statusChanged) void refresh(true);
    },
    destroy() {
      alive = false;
      clearTimeout(timer);
      root.remove();
    },
  };
}

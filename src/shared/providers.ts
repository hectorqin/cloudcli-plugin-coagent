/**
 * One place that describes every provider (coding-agent harness) CoAgent can drive. Adding a harness means adding an
 * id to PROVIDER_IDS and a spec to PROVIDER_SPECS; see docs/HARNESSES.md. Pure data and pure functions only: the shim,
 * the broker and the browser tab all import this file.
 */
import type { Caller, PermissionMode } from './protocol.js';

export const PROVIDER_IDS = ['claude', 'codex', 'antigravity'] as const;
export type Provider = typeof PROVIDER_IDS[number];

/** How a provider's normalized `token_budget` events are read (see broker/usage.ts). */
export type UsageShape =
  /** Context occupancy snapshots; never summed. */
  | 'context'
  /** A bill for the whole turn; summable across turns. */
  | 'turn'
  /** ACP: `session/prompt` bills are turns, `usage_update` snapshots (no input/output tokens) are context. */
  | 'acp';

/** Where the coagent MCP shim gets registered for this provider. Paths are relative to the home directory. */
export type McpRegistration =
  /** Through `claude mcp add-json` (the client rewrites its own config file while running). */
  | { kind: 'claude-cli'; file: readonly string[] }
  /** A `[mcp_servers.coagent]` section in a Codex-style TOML file. */
  | { kind: 'codex-toml'; file: readonly string[] }
  /** An `mcpServers.coagent` entry in a JSON file, marked as ours through an env var. */
  | { kind: 'mcp-json'; file: readonly string[]; toolTimeoutKey?: string };

export interface ProviderSpec {
  id: Provider;
  label: string;
  /**
   * Recognizes this provider from the shim's environment and a tools/call `_meta`, or returns null.
   * PROVIDER_SPECS order is the priority: per-request `_meta` readers must come before env readers, because some
   * harnesses pass their parent's environment (e.g. a leaked CLAUDE_CODE_SESSION_ID) through to MCP children.
   */
  identify(env: NodeJS.ProcessEnv, meta: Record<string, unknown> | undefined, cwd: string): Caller | null;
  /** Permission modes a worker on this provider can run in. */
  permissionModes: readonly PermissionMode[];
  usage: UsageShape;
  /** Default concurrent-worker cap. When set, an over-cap spawn tells the lead to wait instead of switching provider. */
  defaultCap?: number;
  /** Shown once per run, when this provider is first used by a lead or worker. */
  tosWarning?: string;
  /** The client can answer MCP elicitation, so gates can be approved inline. */
  inlineApproval?: boolean;
  mcp: McpRegistration;
  /** Where the coagent skill is installed (relative to home); omitted when the provider gets no skill. */
  skillDir?: readonly string[];
}

export const PROVIDER_SPECS: readonly ProviderSpec[] = [
  {
    id: 'antigravity',
    label: 'Antigravity',
    identify(_env, meta, cwd) {
      const conversation = meta?.['antigravity.google/conversation_id'];
      return typeof conversation === 'string' && conversation
        ? { provider: 'antigravity', providerSessionId: conversation, cwd } : null;
    },
    permissionModes: ['bypassPermissions', 'default', 'acceptEdits', 'plan'],
    usage: 'acp',
    defaultCap: 1,
    tosWarning: 'Google 条款可能将此用法视为第三方 agent 循环，存在封号风险；建议改用 API key 实例。',
    mcp: { kind: 'mcp-json', file: ['.gemini', 'config', 'mcp_config.json'], toolTimeoutKey: 'timeoutSeconds' },
    skillDir: ['.agents', 'skills', 'coagent'],
  },
  {
    id: 'codex',
    label: 'Codex',
    identify(_env, meta, cwd) {
      const turn = (meta?.['x-codex-turn-metadata'] ?? {}) as Record<string, unknown>;
      const thread = turn.thread_id ?? turn.session_id ?? meta?.threadId;
      return typeof thread === 'string' && thread
        ? { provider: 'codex', providerSessionId: thread, cwd: typeof turn.cwd === 'string' ? turn.cwd : cwd } : null;
    },
    permissionModes: ['bypassPermissions', 'acceptEdits'],
    usage: 'turn',
    mcp: { kind: 'codex-toml', file: ['.codex', 'config.toml'] },
    skillDir: ['.agents', 'skills', 'coagent'],
  },
  {
    id: 'claude',
    label: 'Claude',
    identify(env, _meta, cwd) {
      return env.CLAUDE_CODE_SESSION_ID
        ? { provider: 'claude', providerSessionId: env.CLAUDE_CODE_SESSION_ID, cwd: env.CLAUDE_PROJECT_DIR ?? cwd } : null;
    },
    permissionModes: ['bypassPermissions', 'default', 'acceptEdits', 'plan'],
    usage: 'context',
    inlineApproval: true,
    mcp: { kind: 'claude-cli', file: ['.claude.json'] },
    skillDir: ['.claude', 'skills', 'coagent'],
  },
];

const BY_ID = new Map(PROVIDER_SPECS.map((spec) => [spec.id, spec]));

export const isProvider = (value: unknown): value is Provider => typeof value === 'string' && BY_ID.has(value as Provider);

export function providerSpec(id: Provider): ProviderSpec {
  const spec = BY_ID.get(id);
  if (!spec) throw new Error(`Unknown provider "${id}"`);
  return spec;
}

/** "claude, codex, or antigravity" — for error messages. */
export const providerList = (conjunction = 'or') =>
  `${PROVIDER_IDS.slice(0, -1).join(', ')}, ${conjunction} ${PROVIDER_IDS[PROVIDER_IDS.length - 1]}`;

/** "claude/codex/antigravity" — for compact error messages. */
export const providerSlashList = () => PROVIDER_IDS.join('/');

/** "Claude, Codex or Antigravity" — provider labels for user-facing prose. */
export const providerLabelList = (conjunction = 'or') => {
  const labels = PROVIDER_SPECS.map((spec) => spec.label);
  return `${labels.slice(0, -1).join(', ')} ${conjunction} ${labels[labels.length - 1]}`;
};

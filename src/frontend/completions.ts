/**
 * Composer `#` completions (FLEXIBLE-DELEGATION §3.11): the CloudCLI host calls `getInputCompletions(context, host)` when
 * the user types `#` at the start of a message (manifest `inputCompletions`). Level one lists the agent aliases
 * (`#claude`, `#codex`, `#agy`); level two (`#codex:`) lists the models the host knows for that provider.
 * Never throws: any host failure degrades to fewer or no items.
 */

export interface PluginCompletionContext {
  trigger: string;
  query: string;
  textBeforeCursor: string;
  project: { name: string; path: string } | null;
  sessionId: string | null;
  provider: string | null;
}

export interface PluginProviderInfo {
  id: string;
  label: string;
  available?: boolean;
  models?: { value: string; label?: string }[];
}

export interface PluginCompletionHostApi {
  rpc?(method: string, path: string, body?: unknown): Promise<unknown>;
  listProviders?(): Promise<PluginProviderInfo[]>;
}

export interface PluginCompletionItem {
  id: string;
  label: string;
  insertText: string;
  description?: string;
  detail?: string;
  group?: string;
  providerIcon?: string;
  keepOpen?: boolean;
}

interface AgentAlias { alias: string; provider: 'claude' | 'codex' | 'antigravity'; label: string; blurb: string }

export const AGENT_ALIASES: readonly AgentAlias[] = [
  { alias: 'claude', provider: 'claude', label: 'Claude', blurb: 'Claude Code' },
  { alias: 'codex', provider: 'codex', label: 'Codex', blurb: 'OpenAI Codex CLI' },
  { alias: 'agy', provider: 'antigravity', label: 'Antigravity', blurb: 'Google Antigravity' },
];

const GROUP = 'CoAgent';

/** `agy` / `antigravity` → `antigravity`; other known ids as is; unknown → null. */
export function normalizeProvider(name: string): AgentAlias['provider'] | null {
  const key = name.trim().toLowerCase();
  if (key === 'agy' || key === 'antigravity') return 'antigravity';
  if (key === 'claude' || key === 'codex') return key;
  return null;
}

/**
 * The `#` token being completed, when it is the first thing in the message (leading whitespace allowed, even blank
 * lines) and looks like an agent reference: `#`, `#cod`, `#codex:`, `#agy:gem`. `#123`, `# Heading` and a `#` after any
 * text (including on a later line) are not.
 */
export function completionQuery(textBeforeCursor: string): string | null {
  const m = /^\s*#([^\s#]*)$/.exec(textBeforeCursor);
  if (!m) return null;
  const query = m[1];
  if (query && !/^[a-z]/i.test(query)) return null;
  return query;
}

async function providers(host: PluginCompletionHostApi): Promise<PluginProviderInfo[]> {
  if (typeof host.listProviders !== 'function') return [];
  try {
    const list = await host.listProviders();
    return Array.isArray(list) ? list.filter((p) => p && typeof p.id === 'string') : [];
  } catch { return []; }
}

/** Providers switched off in the CoAgent settings, from the broker config (best effort; empty on any failure). */
async function disabledProviders(host: PluginCompletionHostApi): Promise<Set<string>> {
  if (typeof host.rpc !== 'function') return new Set();
  try {
    const config = await host.rpc('GET', 'config') as { providersEnabled?: Record<string, unknown> } | null;
    const enabled = config?.providersEnabled;
    if (!enabled || typeof enabled !== 'object') return new Set();
    return new Set(Object.entries(enabled).filter(([, v]) => v === false).map(([k]) => k));
  } catch { return new Set(); }
}

const findInfo = (list: PluginProviderInfo[], provider: string) =>
  list.find((p) => normalizeProvider(p.id) === provider);

export async function getInputCompletions(context: PluginCompletionContext, host: PluginCompletionHostApi = {}): Promise<PluginCompletionItem[]> {
  try {
    if (!context || context.trigger !== '#') return [];
    const parsed = completionQuery(String(context.textBeforeCursor ?? ''));
    if (parsed === null) return [];
    // The token is parsed from textBeforeCursor itself: a host's `query` may be empty or cut at the colon.
    const query = parsed;
    const colon = query.indexOf(':');
    if (colon >= 0) return await modelItems(query.slice(0, colon), query.slice(colon + 1), host ?? {});
    return await aliasItems(query, context, host ?? {});
  } catch {
    return [];
  }
}

async function aliasItems(query: string, context: PluginCompletionContext, host: PluginCompletionHostApi): Promise<PluginCompletionItem[]> {
  const q = query.toLowerCase();
  const matches = AGENT_ALIASES.filter((a) => a.alias.startsWith(q) || a.provider.startsWith(q) || a.label.toLowerCase().startsWith(q));
  if (!matches.length) return [];
  const [list, disabled] = await Promise.all([providers(host), disabledProviders(host)]);
  const current = context.provider ? normalizeProvider(context.provider) : null;
  return matches.map((a) => {
    const info = findInfo(list, a.provider);
    const notes: string[] = [];
    if (current === a.provider) notes.push('当前会话');
    if (info?.available === false) notes.push('不可用');
    if (disabled.has(a.provider)) notes.push('已在 CoAgent 设置中停用');
    const models = info?.models?.length ?? 0;
    return {
      id: `coagent-agent-${a.alias}`,
      label: `#${a.alias}`,
      insertText: `#${a.alias} `,
      description: `委派给 ${info?.label ?? a.label}（${a.blurb}）${models ? `；输入 : 可选模型（${models} 个）` : '；输入 : 可选模型'}`,
      ...(notes.length ? { detail: notes.join(' · ') } : {}),
      group: GROUP,
      providerIcon: a.provider,
    };
  });
}

async function modelItems(providerName: string, filter: string, host: PluginCompletionHostApi): Promise<PluginCompletionItem[]> {
  const provider = normalizeProvider(providerName);
  if (!provider) return [];
  const alias = AGENT_ALIASES.find((a) => a.alias === providerName.toLowerCase())?.alias
    ?? AGENT_ALIASES.find((a) => a.provider === provider)!.alias;
  const info = findInfo(await providers(host), provider);
  const models = Array.isArray(info?.models) ? info.models.filter((m) => m && typeof m.value === 'string' && m.value) : [];
  const f = filter.toLowerCase();
  return models
    .filter((m) => !f || m.value.toLowerCase().includes(f) || (m.label ?? '').toLowerCase().includes(f))
    .map((m) => ({
      id: `coagent-model-${alias}-${m.value}`,
      label: `#${alias}:${m.value}`,
      insertText: `#${alias}:${m.value} `,
      ...(m.label ? { description: m.label } : {}),
      ...(info?.available === false ? { detail: '不可用' } : {}),
      group: GROUP,
      providerIcon: provider,
    }));
}

/** CoAgent tab. Bundled into one ES module (the host imports it from a Blob URL). */
import type { AgentDTO, EventDTO, GateDTO, MessageDTO, Provider, RunDetailDTO, StateDTO } from '../shared/protocol.js';
import { PROVIDER_IDS, providerLabelList, providerSpec } from '../shared/providers.js';
import { mountDiff, verifyBannerHtml, type InlineDiffComment } from './diffView.js';
import { buildTimeline, laneMustStayExpanded, type Ref, type Row, type Timeline, type Tone, USER_LANE } from './timeline.js';
import { budgetHtml, drawerUsageHtml, laneUsageHtml, runUsageText } from './usage.js';
import { controlsLocked, runKindBadge, runPhase, runPhaseBadge } from './runPhase.js';
import { defaultRunView, firstWritableHelper, type RunViewMode, sessionTreeHtml } from './sessionTree.js';
import { cleanupTarget, recordedCleanupFailure, recordedCleanupStatus, safeWorkerProject } from './workspaceCleanup.js';
import { utcClock } from './clock.js';
import { loadNotificationOptIn, notificationCounts, NotificationDeduper, safeStorage, saveNotificationOptIn } from './notifications.js';

interface PluginContext {
  theme: 'dark' | 'light';
  project: { name: string; path: string } | null;
  session: { id: string; title: string } | null;
}
interface PluginAPI {
  readonly context: PluginContext;
  onContextChange(cb: (ctx: PluginContext) => void): () => void;
  rpc(method: string, path: string, body?: unknown): Promise<unknown>;
  archiveProject?(projectPath: string): Promise<{ ok: true } | { ok: false; error: unknown }>;
  deleteProject?(projectPath: string): Promise<unknown>;
  archiveSession?(sessionId: string): Promise<{ ok: true } | { ok: false; error: unknown }>;
  deleteSession?(sessionId: string): Promise<unknown>;
}

const POLL_MS = 2000;
const HIDDEN_POLL_MS = 10000;
const GUTTER = 64;
const ROW_H = 40;
const TICK_H = 12;
const LANE_COLORS = ['#8b949e', '#4493f8', '#a371f7', '#3fb950', '#d29922', '#db61a2', '#39c5cf'];
let teardown: (() => void) | null = null;

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const httpsUrl = (s: unknown) => typeof s === 'string' && s.startsWith('https://') ? s : null;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, Math.max(1, n - 1))}…` : s);
const hms = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const capText = (caps: Partial<Record<Provider, number>> | undefined) => PROVIDER_IDS
  .map((id) => `${id} ${caps?.[id] ?? providerSpec(id).defaultCap ?? '∞'}`).join(', ');
const providerLabels = PROVIDER_IDS.map((id) => providerSpec(id).label).join('/');
const sessionRunsSignature = (runs: StateDTO['sessionRuns']) => runs ? JSON.stringify(runs.map((run) =>
  [run.id, run.status, run.archived === true, run.planStatus, run.parentRunId ?? null, run.phase])) : null;

const CSS = `
.ca{--bg:#fff;--fg:#1f2328;--muted:#656d76;--line:#d0d7de;--card:#f6f8fa;--accent:#0969da;--ok:#1a7f37;--bad:#cf222e;--warn:#9a6700;
  font:13px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--fg);background:var(--bg);min-height:100%;box-sizing:border-box;display:flex;flex-direction:column}
.ca.dark{--bg:#0d1117;--fg:#e6edf3;--muted:#8d96a0;--line:#30363d;--card:#161b22;--accent:#4493f8;--ok:#3fb950;--bad:#f85149;--warn:#d29922}
.ca *{box-sizing:border-box}
.ca .pad{padding:12px 16px}
.ca h2{font-size:15px;margin:0}.ca h3{font-size:12px;margin:14px 0 8px;color:var(--muted);text-transform:uppercase;letter-spacing:.04em}
.ca .sub{color:var(--muted);font-size:12px}
.ca .card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 12px;margin-bottom:8px}
.ca .row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}.ca .grow{flex:1;min-width:0}
.ca .badge{display:inline-block;padding:0 7px;border-radius:999px;border:1px solid var(--line);font-size:11px;line-height:18px;white-space:nowrap}
.ca .t-accent,.ca .b-lead{color:var(--accent);border-color:var(--accent)}.ca .t-warn,.ca .b-running,.ca .b-starting,.ca .b-pending,.ca .b-interrupted,.ca .b-paused{color:var(--warn);border-color:var(--warn)}
.ca .t-ok,.ca .b-reported,.ca .b-merged,.ca .b-approved{color:var(--ok);border-color:var(--ok)}.ca .t-error,.ca .b-error,.ca .b-rejected,.ca .b-expired,.ca .b-failed{color:var(--bad);border-color:var(--bad)}.ca .b-ending{color:var(--warn);border-color:var(--warn)}
.ca pre{white-space:pre-wrap;word-break:break-word;margin:6px 0 0;font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;max-height:40vh;overflow:auto}
.ca .files{margin:6px 0;border:1px solid var(--line);border-radius:6px;overflow:hidden}.ca .file{display:flex;gap:8px;padding:3px 7px;border-top:1px solid var(--line);font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace}.ca .file:first-child{border-top:0}.ca .file .path{flex:1;min-width:0;overflow-wrap:anywhere}.ca .plus{color:var(--ok)}.ca .minus{color:var(--bad)}
.ca details>summary{cursor:pointer;color:var(--muted)}
.ca button{font:inherit;font-size:12px;padding:3px 10px;border-radius:6px;border:1px solid var(--line);background:var(--bg);color:var(--fg);cursor:pointer;white-space:nowrap}
.ca button.primary{background:var(--accent);border-color:var(--accent);color:#fff}.ca button.danger{color:var(--bad)}
.ca button:disabled{opacity:.5;cursor:default}
.ca textarea,.ca input{font:inherit;width:100%;padding:5px 8px;border-radius:6px;border:1px solid var(--line);background:var(--bg);color:var(--fg)}
.ca textarea{min-height:52px;resize:vertical}
.ca .err{color:var(--bad)}
.ca .top{position:sticky;top:0;z-index:3;background:var(--bg);border-bottom:1px solid var(--line)}
.ca .global-bar,.ca .run-bar{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 16px;min-width:0}
.ca .global-title,.ca .run-identity,.ca .run-actions{display:flex;align-items:center;gap:7px;flex-wrap:wrap;min-width:0}
.ca .global-title{flex:1 1 auto}.ca .global-title h2{flex:none}
.ca .menu{position:relative;flex:none}.ca .menu>summary{list-style:none;border:1px solid var(--line);border-radius:6px;padding:3px 10px;background:var(--bg);color:var(--fg);white-space:nowrap}
.ca .menu>summary::-webkit-details-marker{display:none}.ca .menu[open]>summary{border-color:var(--accent)}
.ca .menu-panel{position:absolute;right:0;top:calc(100% + 5px);z-index:5;width:max-content;max-width:min(360px,calc(100vw - 24px));padding:10px;background:var(--card);border:1px solid var(--line);border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.18)}
.ca .menu-panel .row+.row{margin-top:7px}.ca .registration-detail{overflow-wrap:anywhere;max-width:330px}
.ca .run-bar{border-top:1px solid var(--line);align-items:flex-start}.ca .run-identity{flex:1 1 440px}.ca .run-actions{justify-content:flex-end;flex:0 1 auto}
.ca .run-switch{display:flex;align-items:center;gap:4px;flex-wrap:wrap;min-width:0}.ca .run-switch select{min-width:150px;max-width:260px;width:100%;padding:3px 7px;border-radius:6px;border:1px solid var(--line);background:var(--bg);color:var(--fg)}
.ca .run-meta{display:flex;gap:5px 14px;align-items:center;flex-wrap:wrap;padding:0 16px 8px;color:var(--muted);font-size:11px;min-width:0}
.ca .run-budget{padding:0 16px 5px}
.ca .meta-item{display:flex;gap:4px;min-width:0}.ca .meta-item b{color:var(--fg);font-weight:500}.ca .meta-path{flex:1 1 260px}.ca .meta-path b{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.ca .cleanup-menu .menu-panel{min-width:260px}.ca .cleanup-menu .menu-panel>.row{align-items:flex-start}
.ca .pending{display:flex;gap:8px;align-items:center;padding:6px 16px;background:color-mix(in srgb,var(--warn) 14%,var(--bg));border-top:1px solid var(--line)}
.ca .scroll{overflow-x:auto;flex:1}
.ca .lanes{display:flex;position:sticky;top:0;z-index:2;background:var(--bg);border-bottom:1px solid var(--line)}
.ca .lane-h{padding:6px 8px;border-left:1px solid var(--line);cursor:pointer;overflow:hidden}
.ca .lane-h:hover{background:var(--card)}.ca .lane-h.me{box-shadow:inset 0 -2px 0 var(--accent)}
.ca .lane-h b{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ca .timeline-tools{display:flex;gap:6px;align-items:center;padding:8px 16px;border-bottom:1px solid var(--line);flex-wrap:wrap}
.ca .timeline-tools select,.ca .timeline-tools input{width:auto;min-width:110px;padding:3px 7px}
.ca .folded-lanes{padding:8px 16px 0}.ca .folded-lane{width:100%;text-align:left;margin-bottom:6px;padding:6px 10px}
.ca svg{display:block}
.ca svg .hit{cursor:pointer}.ca svg .hit:hover text{text-decoration:underline}
.ca svg text{font:12px system-ui,-apple-system,"Segoe UI",sans-serif;fill:var(--fg)}
.ca svg .time{fill:var(--muted);font-size:11px}
.ca .drawer{position:sticky;bottom:0;z-index:3;background:var(--card);border-top:1px solid var(--line);padding:10px 16px;max-height:55vh;overflow:auto}
.ca .spin{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--warn);animation:ca-p 1s infinite}
@keyframes ca-p{50%{opacity:.25}}
.ca .pulse{animation:ca-p 1.2s infinite}
.ca .b-adhoc{color:var(--accent);border-color:var(--accent)}.ca .t-muted{color:var(--muted)}
.ca .view-switch{display:flex;gap:4px;align-items:center}.ca .view-switch button[aria-pressed="true"]{border-color:var(--accent);color:var(--accent)}
.ca .session-tree{padding:8px 16px}
.ca .tree-node{padding:6px 8px 6px calc(8px + var(--depth,0) * 22px);border-bottom:1px solid var(--line)}
.ca .tree-node.selected{background:var(--card)}.ca .tree-node.me{box-shadow:inset 2px 0 0 var(--accent)}
.ca .tree-main{cursor:pointer}.ca .tree-main:hover b{text-decoration:underline}
.ca .tree-toggle{padding:0 6px;min-width:42px}.ca .tree-toggle-spacer{display:inline-block;width:42px}
.ca .tree-summary{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.ca .tree-warn{color:var(--warn)}
.ca .unreviewed{border:1px solid var(--bad);border-radius:8px;padding:8px 10px;margin:8px 0;background:color-mix(in srgb,var(--bad) 8%,var(--bg))}
.ca .settings-field{display:flex;gap:6px;align-items:center}.ca .settings-field input,.ca .settings-field select{width:auto;max-width:180px}
.ca .notice{display:flex;gap:8px;align-items:center;padding:6px 16px;background:color-mix(in srgb,var(--accent) 10%,var(--bg));border-top:1px solid var(--line)}
.ca .attention-bar{display:flex;gap:6px;align-items:center;flex-wrap:wrap;padding:5px 16px;background:color-mix(in srgb,var(--warn) 10%,var(--bg));border-top:1px solid var(--line);font-size:12px}
.ca .attention-item{display:inline-flex;gap:5px;align-items:center;padding:2px 8px;border-radius:999px;border:1px solid var(--warn);background:var(--bg);color:var(--fg);font-size:11.5px;cursor:pointer}
.ca .attention-item:hover{border-color:var(--accent);color:var(--accent)}
.ca .trust-banner{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:7px 16px;background:color-mix(in srgb,var(--bad) 8%,var(--bg));border-top:1px solid var(--line);font-size:12px}
.ca .trust-banner code{padding:1px 5px;border-radius:4px;background:var(--card);border:1px solid var(--line);font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
@media(max-width:600px){
  .ca .global-bar,.ca .run-bar{padding:8px 10px;align-items:flex-start}.ca .global-title{padding-top:2px}.ca .run-identity,.ca .run-actions{flex-basis:100%;justify-content:flex-start}
  .ca .run-bar{flex-wrap:wrap}.ca .run-meta{padding:0 10px 8px}.ca .run-budget{padding-left:10px;padding-right:10px}.ca .meta-path{flex-basis:100%}.ca .menu-panel{position:fixed;right:10px;top:auto;margin-top:5px}
  .ca .pending{padding:6px 10px;flex-wrap:wrap}.ca .pending .grow{flex-basis:260px}
}
`;

const toneColor = (t: Tone) => ({ neutral: 'var(--fg)', ok: 'var(--ok)', accent: 'var(--accent)', warn: 'var(--warn)', error: 'var(--bad)', muted: 'var(--muted)' })[t];

export function mount(container: HTMLElement, api: PluginAPI) {
  const root = document.createElement('div');
  root.className = 'ca';
  const style = document.createElement('style');
  style.textContent = CSS;
  container.append(style, root);

  let state: StateDTO | null = null;
  let lastJson = '';
  let error = '';
  let selectedRun: string | null = null;
  let allRuns = false;
  let showArchived = false;
  let selected: Ref | { type: 'agent'; id: string } | null = null;
  let firstPaint = true;
  let diagnosticsOpen = false;
  let diagnostics: unknown = null;
  const drafts = new Map<string, string>();
  const cleanupResults = new Map<string, string>();
  const cleanupFailureActions = new Map<string, 'archive' | 'delete'>();
  const cleanupPending = new Set<string>();
  const fullResults = new Map<string, string>();
  const loadedMessages = new Map<string, Map<number, MessageDTO>>();
  const loadedEvents = new Map<string, Map<number, EventDTO>>();
  const moreOlderMessages = new Map<string, boolean>();
  const moreOlderEvents = new Map<string, boolean>();
  let endPanelRun: string | null = null;
  /** Lightweight header menus the user opened: kept open across polling and action redraws. */
  const openMenus = new Set<string>();
  /** Gate diffs the user opened: kept open across re-renders (the diff itself is cached by diffView). */
  const openDiffs = new Set<number>();
  /** Draft inline diff comments per merge gate id (kept in page memory across Unified/Split toggles and refreshes). */
  const inlineCommentsByGate = new Map<number, InlineDiffComment[]>();
  /** Unreviewed merge gates open their full diff once by default; afterwards the user's toggle wins. */
  const autoOpened = new Set<number>();
  /** The last batch archive of ended adhoc runs had failures (its result line is shown as an error). */
  let archiveFailed = false;
  const notificationDeduper = new NotificationDeduper();
  let notificationsEnabled = loadNotificationOptIn(safeStorage());
  let versionChecks = true;
  /** Session/run target that produced `state`; incremental cursors are valid only while this target is unchanged. */
  let stateTarget: string | null = null;
  let lastHiddenPoll = 0;
  const expandedByRun = new Map<string, Record<string, boolean>>();
  const filters = { onlyActive: false, provider: '', role: '', text: '' };
  /** Per run: the user's choice between the session tree and the swimlane timeline (default from the run kind). */
  const viewModes = new Map<string, RunViewMode>();
  /** Per run: session tree fold overrides. */
  const treeFolds = new Map<string, Record<string, boolean>>();
  /** adhoc runs whose one-time "writable helper runs in its own worktree" notice was dismissed. */
  const writableNoticeSeen = new Set<string>(loadSeenNotices());
  const viewMode = (run: RunDetailDTO['run']) => viewModes.get(run.id) ?? defaultRunView(run);
  const treeFold = (runId: string) => { let v = treeFolds.get(runId); if (!v) { v = {}; treeFolds.set(runId, v); } return v; };

  const foldKey = (runId: string) => `coagent.timeline.expanded.${runId}`;
  const expansions = (runId: string) => {
    let value = expandedByRun.get(runId);
    if (value) return value;
    value = {};
    try {
      const parsed = JSON.parse(safeStorage()?.getItem(foldKey(runId)) ?? '{}') as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) value = Object.fromEntries(
        Object.entries(parsed as Record<string, unknown>).filter(([, v]) => typeof v === 'boolean')) as Record<string, boolean>;
    } catch { /* blocked storage or malformed old value: use defaults */ }
    expandedByRun.set(runId, value);
    return value;
  };
  const saveExpansion = (runId: string, agentId: string, expanded: boolean) => {
    const value = expansions(runId);
    value[agentId] = expanded;
    try { safeStorage()?.setItem(foldKey(runId), JSON.stringify(value)); } catch { /* blocked/private storage */ }
  };

  const applyTheme = () => root.classList.toggle('dark', api.context.theme === 'dark');
  applyTheme();

  async function refresh(force = false) {
    const ctx = api.context;
    const q = new URLSearchParams();
    if (ctx.session?.id && !allRuns) q.set('session', ctx.session.id);
    if (selectedRun) q.set('run', selectedRun);
    if (showArchived) q.set('archived', '1');
    const target = selectedRun ? `run:${selectedRun}` : allRuns ? 'all-runs' : `session:${ctx.session?.id ?? ''}`;
    const loadedRun = selectedRun ?? state?.current?.run.id;
    if (versionChecks && target === stateTarget && loadedRun && loadedMessages.has(loadedRun)) {
      q.set('after_message', String(Math.max(...loadedMessages.get(loadedRun)!.keys(), 0)));
      q.set('after_event', String(Math.max(...loadedEvents.get(loadedRun)!.keys(), 0)));
    }
    try {
      if (!force && versionChecks && loadedRun && state?.revision) {
        try {
          const versionQuery = new URLSearchParams();
          if (ctx.session?.id && !allRuns) versionQuery.set('session', ctx.session.id);
          if (selectedRun) versionQuery.set('run', selectedRun);
          else if (!ctx.session?.id || allRuns) versionQuery.set('run', loadedRun);
          const version = await api.rpc('GET', `state/version?${versionQuery}`) as { runId?: unknown; revision?: unknown; sessionRuns?: StateDTO['sessionRuns'] };
          const sessionRunsUnchanged = version.sessionRuns === undefined
            || sessionRunsSignature(version.sessionRuns) === sessionRunsSignature(state.sessionRuns);
          if (version.runId === state.current?.run.id && typeof version.revision === 'string'
            && version.revision === state.revision && sessionRunsUnchanged) {
            if (error) { error = ''; render(); }
            return;
          }
          // The session now resolves to another run. Its first page must be the newest page, not an incremental
          // request using ids from the run that happened to be displayed before it.
          if (version.runId !== state.current?.run.id) {
            q.delete('after_message');
            q.delete('after_event');
          }
        } catch {
          // Fall through to full state. A successful response below re-enables checks on a new broker.
          versionChecks = false;
          q.delete('after_message');
          q.delete('after_event');
        }
      }
      let next = (await api.rpc('GET', `state?${q}`)) as StateDTO;
      if ((q.has('after_message') || q.has('after_event')) && next.current?.run.id !== loadedRun) {
        q.delete('after_message');
        q.delete('after_event');
        next = (await api.rpc('GET', `state?${q}`)) as StateDTO;
      }
      stateTarget = target;
      versionChecks = typeof next.revision === 'string';
      error = '';
      const json = JSON.stringify(next);
      if (!force && json === lastJson) return;
      state = next;
      if (next.current) {
        const id = next.current.run.id;
        const incremental = q.has('after_message') || q.has('after_event');
        // A cursor-free response is the broker's newest page. Replace any partial cache for this run so an older
        // visit cannot leave a gap between cached rows and the new page; paging back starts at this page's boundary.
        const messages = incremental ? loadedMessages.get(id) ?? new Map<number, MessageDTO>() : new Map<number, MessageDTO>();
        const events = incremental ? loadedEvents.get(id) ?? new Map<number, EventDTO>() : new Map<number, EventDTO>();
        for (const message of next.current.messages) messages.set(message.id, message);
        for (const event of next.current.events) events.set(event.id, event);
        loadedMessages.set(id, messages);
        loadedEvents.set(id, events);
        if (!incremental) {
          moreOlderMessages.set(id, next.history?.beforeMessage != null);
          moreOlderEvents.set(id, next.history?.beforeEvent != null);
        }
        next.current.messages = [...messages.values()].sort((a, b) => a.id - b.id);
        next.current.events = [...events.values()].sort((a, b) => a.id - b.id);
        next.history = loadedCursor(id);
      }
      lastJson = json;
      showNotifications(next);
    } catch (e) {
      error = (e as Error).message;
    }
    render();
  }

  /** Never throws: a notification problem must not stop the refresh that called it. */
  function showNotifications(next: StateDTO) {
    try {
      const intents = notificationDeduper.next(next.current);
      if (!notificationsEnabled || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
      for (const intent of intents) {
        let notice: Notification;
        try {
          notice = new Notification(intent.title, { body: intent.body, tag: intent.key });
        } catch {
          // e.g. "Illegal constructor" on Chrome Android (only service workers may notify there): turn off quietly.
          notificationsEnabled = false;
          saveNotificationOptIn(safeStorage(), false);
          return;
        }
        notice.onclick = () => {
          window.focus();
          if (intent.target) selected = intent.target.type === 'agent'
            ? { type: 'agent', id: intent.target.id } : { type: 'gate', id: intent.target.id };
          render();
          notice.close();
        };
      }
    } catch { /* never block refresh */ }
  }

  async function act(fn: () => Promise<unknown>) {
    try { await fn(); } catch (e) { error = (e as Error).message; }
    await refresh(true);
  }

  async function loadOlder() {
    const runId = state?.current?.run.id;
    if (!runId) return;
    const cursor = loadedCursor(runId);
    if (!cursor.beforeEvent && !cursor.beforeMessage) return;
    const q = new URLSearchParams({ run: runId });
    if (api.context.session?.id) q.set('session', api.context.session.id);
    q.set('before_event', String(cursor.beforeEvent ?? 0));
    q.set('before_message', String(cursor.beforeMessage ?? 0));
    const older = await api.rpc('GET', `state?${q}`) as StateDTO;
    if (!state?.current || !older.current) return;
    const messages = loadedMessages.get(runId)!;
    const events = loadedEvents.get(runId)!;
    for (const message of older.current.messages) messages.set(message.id, message);
    for (const event of older.current.events) events.set(event.id, event);
    if (cursor.beforeMessage) moreOlderMessages.set(runId, older.history?.beforeMessage != null);
    if (cursor.beforeEvent) moreOlderEvents.set(runId, older.history?.beforeEvent != null);
    state.current.messages = [...messages.values()].sort((a, b) => a.id - b.id);
    state.current.events = [...events.values()].sort((a, b) => a.id - b.id);
    state.history = loadedCursor(runId);
    lastJson = ''; // the next ordinary poll may replace this accumulated view with the newest page.
    render();
  }

  function loadedCursor(runId: string) {
    const min = <T extends { id: number }>(items: Map<number, T> | undefined) => items?.size ? Math.min(...items.keys()) : null;
    return {
      beforeMessage: moreOlderMessages.get(runId) ? min(loadedMessages.get(runId)) : null,
      beforeEvent: moreOlderEvents.get(runId) ? min(loadedEvents.get(runId)) : null,
    };
  }

  function render(interactive = false) {
    // Never re-render under the user's cursor; the next poll after blur catches up.
    const active = document.activeElement;
    if (!interactive && active && root.contains(active) && /^(TEXTAREA|INPUT|SELECT)$/.test(active.tagName)) return;
    const atBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 60;
    const keepTop = container.scrollTop;
    const scroller = root.querySelector<HTMLElement>('.scroll');
    const keepLeft = scroller?.scrollLeft ?? 0;
    const keepDrawer = root.querySelector<HTMLElement>('.drawer')?.scrollTop ?? 0;
    // Opened diffs survive the redraw as live DOM (no re-parse/re-highlight; collapsed files and layout are kept).
    const theme = api.context.theme;
    const mounted = new Map<number, HTMLElement>();
    for (const el of root.querySelectorAll<HTMLDetailsElement>('details[data-diff][data-loaded]')) {
      const host = el.querySelector<HTMLElement>(':scope > .cad-host');
      if (host && !host.dataset.failed && el.dataset.theme === theme) mounted.set(Number(el.dataset.diff), host);
    }
    root.innerHTML = view();
    const renderedMenus = new Set<string>();
    for (const el of root.querySelectorAll<HTMLDetailsElement>('details[data-menu]')) {
      const key = el.dataset.menu!;
      renderedMenus.add(key);
      if (openMenus.has(key)) el.open = true;
    }
    for (const key of openMenus) if (!renderedMenus.has(key)) openMenus.delete(key);
    for (const el of root.querySelectorAll<HTMLTextAreaElement | HTMLInputElement>('[data-draft]')) {
      el.value = drafts.get(el.dataset.draft!) ?? '';
      el.addEventListener('input', () => drafts.set(el.dataset.draft!, el.value));
    }
    for (const el of root.querySelectorAll<HTMLDetailsElement>('details[data-diff][data-auto-open]')) {
      const id = Number(el.dataset.diff);
      if (!autoOpened.has(id)) { autoOpened.add(id); openDiffs.add(id); }
    }
    for (const el of root.querySelectorAll<HTMLDetailsElement>('details[data-diff]')) {
      const id = Number(el.dataset.diff);
      if (!openDiffs.has(id)) continue;
      const host = mounted.get(id);
      if (host) { el.append(host); el.dataset.loaded = 'true'; el.dataset.theme = theme; }
      el.open = true; // without a kept host, the toggle event mounts it afresh
    }
    const dr = root.querySelector<HTMLElement>('.drawer');
    if (dr) dr.scrollTop = keepDrawer;
    const sc = root.querySelector<HTMLElement>('.scroll');
    if (sc) sc.scrollLeft = keepLeft;
    container.scrollTop = firstPaint || atBottom ? container.scrollHeight : keepTop;
    if (state?.current) firstPaint = false;
  }

  // ── views ───────────────────────────────────────────────────────
  function view(): string {
    const errHtml = error ? `<div class="pad err">${esc(error)}</div>` : '';
    if (!state) return `<div class="pad"><h2>CoAgent</h2><div class="sub">Loading…</div></div>${errHtml}`;
    if (!state.setup.apiKeyConfigured) {
      return `<div class="pad"><h2>CoAgent</h2>${errHtml}<div class="card" style="margin-top:10px"><b>Setup needed.</b>
        CoAgent dispatches agents through CloudCLI's Agent API. Create a key in CloudCLI Settings → API Keys and paste it here.
        It is verified against CloudCLI and stored as this plugin's secret in <code>~/.claude-code-ui/plugins.json</code>.
        <div class="row" style="margin-top:8px"><input class="grow" style="width:auto" type="password" data-draft="apikey" placeholder="ck_…">
        <button class="primary" data-act="setup">Save</button></div></div></div>`;
    }
    return state.current ? runView(state.current, errHtml) : runsView(errHtml);
  }

  function header() {
    const registration = Object.entries(state!.setup.registration);
    const regText = registration.map(([k, v]) => `${k} ${v}`).join(' · ') || 'pending';
    const registered = (entries: [string, string][]) => entries.length > 0 && entries.every(([, value]) => value === 'registered');
    const mcpOk = registered(registration.filter(([key]) => !key.includes('skill')));
    const skillsOk = registered(registration.filter(([key]) => key.includes('skill')));
    const registrationOk = mcpOk && skillsOk && state!.setup.autoRegister;
    const counts = notificationCounts(state!.current);
    const attention = `${counts.pendingGates ? `<span class="badge b-pending" data-badge="gates">${counts.pendingGates} pending</span>` : ''}
      ${counts.attentionAgents ? `<span class="badge b-error" data-badge="agents">${counts.attentionAgents} paused/error</span>` : ''}`;
    const enabled: Partial<Record<Provider, boolean>> = state!.setup.providersEnabled ?? {};
    const providerToggles = PROVIDER_IDS.map((provider) =>
      `<label class="sub"><input style="width:auto" type="checkbox" data-act="provider-toggle" data-provider="${provider}"${enabled[provider] !== false ? ' checked' : ''}> ${provider}</label>`).join('');
    return `<div class="global-bar"><div class="global-title"><h2>CoAgent</h2>
      <span class="badge ${registrationOk ? 't-ok' : 't-warn'}" title="${esc(`MCP + skill: ${regText} · automatic registration ${state!.setup.autoRegister ? 'on' : 'off'}`)}">MCP ${mcpOk ? '✓' : '!'} · skills ${skillsOk ? '✓' : '!'}</span>${attention}</div>
      <details class="menu settings-menu" data-menu="settings"><summary>Settings</summary><div class="menu-panel">
        <div class="registration-detail sub">MCP + skill: ${esc(regText)} · automatic registration ${state!.setup.autoRegister ? 'on' : 'off'}</div>
        <div class="row"><span class="sub">Participating providers:</span>${providerToggles}</div>
        <div class="row"><label class="sub"><input style="width:auto" type="checkbox" data-act="notifications"${notificationsEnabled ? ' checked' : ''}> Browser notifications</label></div>
        ${delegationSettings()}
        <div class="row"><button data-act="register">Register MCP (${providerLabels}) + skills</button><button class="danger" data-act="unregister">Unregister MCP (${providerLabels}) + skills</button>
          <button data-act="diagnostics">${diagnosticsOpen ? 'Hide diagnostics' : 'Diagnostics'}</button></div>
      </div></details></div>${attentionBar()}${trustBanners()}${diagnosticsView()}`;
  }

  function attentionBar(): string {
    const items = (state?.runs ?? []).filter((r) =>
      r.status === 'active'
      && (r.pendingGates > 0 || (r.pausedCount ?? 0) > 0 || (r.errorCount ?? 0) > 0 || (r.needsInputCount ?? 0) > 0),
    );
    if (!items.length) return '';
    const pills = items.map((r) => {
      const parts: string[] = [];
      if (r.pendingGates > 0) parts.push(`${r.pendingGates} gate${r.pendingGates === 1 ? '' : 's'}`);
      if ((r.needsInputCount ?? 0) > 0) parts.push(`${r.needsInputCount} needs you`);
      if ((r.pausedCount ?? 0) > 0) parts.push(`${r.pausedCount} paused`);
      if ((r.errorCount ?? 0) > 0) parts.push(`${r.errorCount} error`);
      const active = state?.current?.run.id === r.id;
      return `<button type="button" class="attention-item" data-act="open-run" data-id="${esc(r.id)}"${active ? ' aria-current="true"' : ''}><b>${esc(r.id)}</b><span>${esc(parts.join(' · '))}</span></button>`;
    }).join('');
    return `<div class="attention-bar" data-attention-bar><span class="sub"><b>Attention:</b></span>${pills}</div>`;
  }

  function trustBanners(): string {
    const prompts = state?.pendingTrust ?? [];
    if (!prompts.length) return '';
    return prompts.map((p, i) => `<div class="trust-banner" data-trust-banner="${i}">
      <span class="grow"><b>Untrusted repo ${esc(p.kind)} command</b> (${esc(p.repoPath)} · <code>${esc(p.commandHash.slice(0, 10))}</code>):
      <code>${esc(p.command)}</code></span>
      <button class="primary" data-act="trust-command" data-idx="${i}">Trust command</button>
      <button data-act="dismiss-trust" data-idx="${i}">Skip for now</button></div>`).join('');
  }

  function delegationSettings(): string {
    const setup = state!.setup;
    const idle = setup.adhocIdleMinutes ?? 120;
    const budget = setup.adhocBudgetTokens ?? null;
    const provider = setup.delegateDefaultProvider ?? null;
    const options = [['', '自动（优先另一可用 provider）'], ['claude', 'claude'], ['codex', 'codex'], ['antigravity', 'antigravity']]
      .map(([value, label]) => `<option value="${value}"${(provider ?? '') === value ? ' selected' : ''}>${label}</option>`).join('');
    return `<div class="delegation-settings" data-delegation-settings><div class="sub"><b>委派（delegate）</b></div>
      <div class="row settings-field"><label class="sub" for="ca-adhoc-idle">空闲自动结束（分钟）</label>
        <input id="ca-adhoc-idle" type="number" min="1" step="1" data-setting="adhocIdleMinutes" value="${esc(idle)}" placeholder="120"></div>
      <div class="row settings-field"><label class="sub" for="ca-adhoc-budget">委派 token 预算</label>
        <input id="ca-adhoc-budget" type="number" min="1" step="1" data-setting="adhocBudgetTokens" value="${budget == null ? '' : esc(budget)}" placeholder="不限"></div>
      <div class="sub">留空表示不限；只统计 Codex / Antigravity 轮次用量，Claude 不计入。</div>
      <div class="row settings-field"><label class="sub" for="ca-delegate-provider">默认委派 provider</label>
        <select id="ca-delegate-provider" data-setting="delegateDefaultProvider">${options}</select></div>
      ${cleanupResults.get('settings') ? `<div class="sub ${cleanupResults.get('settings')!.startsWith('Error:') ? 'err' : ''}" data-settings-result>${esc(cleanupResults.get('settings'))}</div>` : ''}</div>`;
  }

  async function saveSetting(key: string, raw: string) {
    let value: number | string | null;
    if (key === 'delegateDefaultProvider') value = raw || null;
    else if (key === 'adhocBudgetTokens' && raw.trim() === '') value = null;
    else {
      const n = Number(raw);
      if (!Number.isInteger(n) || n <= 0) { cleanupResults.set('settings', `Error: ${key} 必须是正整数`); render(true); return; }
      value = n;
    }
    try {
      await api.rpc('PUT', 'config', { [key]: value });
      cleanupResults.set('settings', '已保存');
    } catch (e) { cleanupResults.set('settings', `Error: ${(e as Error).message}`); }
    await refresh(true);
    render(true);
  }

  function diagnosticsView() {
    if (!diagnosticsOpen) return '';
    return `<div class="pad" style="padding-top:0"><div class="card"><b>Diagnostics</b>
      ${diagnostics === null ? '<div class="sub">Loading…</div>' : `<pre>${esc(JSON.stringify(diagnostics, null, 2))}</pre>`}</div></div>`;
  }

  function runsView(errHtml: string): string {
    const runs = state!.runs;
    const templates = state!.templates ?? [];
    const intro = `<div class="card sub">This session is not part of a coagent run. Ask any ${providerLabelList()} session to
      “plan this and delegate it to sub-agents”: it calls <code>submit_plan</code> and becomes the lead.</div>`;
    const templateList = `<h3>Templates</h3>${state!.templatesError ? `<div class="card err">${esc(state!.templatesError)}</div>` : ''}${templates.map((template) => `<div class="card"><div class="row"><b>${esc(template.name)}</b><span class="badge">${esc(template.source)}</span></div>
      <div class="sub">${esc(template.description)}</div><div class="sub">${template.steps.map((step) => esc(step.role)).join(' → ')}</div></div>`).join('')}`;
    const byId = new Map(runs.map((run) => [run.id, run]));
    const phase = (run: typeof runs[number]) => { let n = 1; let current = run; const seen = new Set<string>(); while (current.parentRunId && !seen.has(current.id)) { seen.add(current.id); n++; const parent = byId.get(current.parentRunId); if (!parent) break; current = parent; } return n; };
    const endedAdhoc = runs.filter((r) => r.kind === 'adhoc' && r.status === 'ended');
    const listed = runs.filter((r) => !endedAdhoc.includes(r));
    const unarchivedAdhoc = endedAdhoc.filter((r) => !r.archived);
    const archivableAdhoc = adhocArchiveTargets();
    const archiveHint = !unarchivedAdhoc.length ? '没有待归档的委派 run。'
      : !archivableAdhoc.length ? '只有该委派 run 的 lead 会话才能归档：请在 lead 会话中打开 CoAgent 标签页。'
        : archivableAdhoc.length < unarchivedAdhoc.length ? `另有 ${unarchivedAdhoc.length - archivableAdhoc.length} 个不属于当前会话，将跳过。` : '';
    const archiveResult = cleanupResults.get('archive-adhoc');
    const runCard = (r: typeof runs[number]) => `<div class="card row" data-run-card="${esc(r.id)}">
      <div class="grow"><b>${esc(r.id)}</b> ${runPhaseBadge(r)} <span class="badge">Phase ${phase(r)}</span>${r.archived ? ' <span class="badge">archived</span>' : ''}
        ${runKindBadge(r)}${r.pendingGates ? ` <span class="badge b-pending">${r.pendingGates} waiting for you</span>` : ''}
        <div class="sub">${r.parentRunId ? `parent: ${esc(r.parentRunId)} · ` : ''}${esc(r.projectPath)} · ${r.agentCount} agents · merge: ${esc(r.mergeStrategy ?? 'local')} · caps: ${esc(capText(r.providerCaps))} · auto-handoff: ${esc(r.autoHandoffAfterMinutes == null ? 'off' : `${r.autoHandoffAfterMinutes}m`)} · ${esc(new Date(r.createdAt).toLocaleString())}</div>
        ${r.usage ? `<div class="sub">${esc(runUsageText(r.usage))}</div>` : ''}${budgetHtml(r.usage, r.budgetTokens)}</div>
      <button data-act="open-run" data-id="${esc(r.id)}">View</button></div>`;
    const adhocGroup = endedAdhoc.length ? `<details class="adhoc-ended" data-menu="adhoc-ended"><summary>委派 · 已结束 (${endedAdhoc.length})</summary>
      <div class="row" style="margin:6px 0"><button data-act="archive-adhoc"${!archivableAdhoc.length || cleanupPending.has('archive-adhoc') ? ' disabled' : ''}>批量归档 (${archivableAdhoc.length})</button>
        <span class="sub">归档 run 记录并清理已合并的 worktree 与分支；未合并的 worktree、分支及 CloudCLI 会话会保留。</span>
        ${archiveHint ? `<span class="sub" data-archive-adhoc-hint>${esc(archiveHint)}</span>` : ''}
        ${archiveResult ? `<span class="sub${archiveFailed ? ' err' : ''}" data-archive-adhoc-result>${esc(archiveResult)}</span>` : ''}</div>
      ${endedAdhoc.map(runCard).join('')}</details>` : '';
    return `${header()}${errHtml}<div class="pad" style="padding-top:0">${intro}${templateList}<label class="sub"><input style="width:auto" type="checkbox" data-act="show-archived"${showArchived ? ' checked' : ''}> Show archived (${state!.archivedRunsCount ?? 0})</label>${runs.length ? `<h3>Runs by phase chain</h3>${listed.map(runCard).join('')}${adhocGroup}` : ''}</div>`;
  }

  /** Ended, unarchived adhoc runs this session may manage; archived as the current session only (never as another lead). */
  function adhocArchiveTargets() {
    const me = state?.me;
    if (!me) return [];
    return state!.runs.filter((r) => r.kind === 'adhoc' && r.status === 'ended' && !r.archived && r.canManage === true);
  }

  async function archiveAdhocRuns() {
    if (!state || cleanupPending.has('archive-adhoc')) return;
    const me = state.me;
    const targets = adhocArchiveTargets();
    if (!me || !targets.length) return;
    archiveFailed = false;
    cleanupPending.add('archive-adhoc');
    cleanupResults.set('archive-adhoc', `归档中… 0/${targets.length}`);
    render();
    let ok = 0;
    const failed: string[] = [];
    for (const r of targets) {
      try {
        await api.rpc('POST', `runs/${r.id}/archive`, { agentId: me });
        ok++;
      } catch (e) { failed.push(`${r.id} (${(e as Error).message})`); }
      cleanupResults.set('archive-adhoc', `归档中… ${ok + failed.length}/${targets.length}`);
      render();
    }
    archiveFailed = failed.length > 0;
    cleanupResults.set('archive-adhoc', `已归档 ${ok} 个委派 run${failed.length ? `；失败：${failed.join(', ')}` : ''}。`);
    cleanupPending.delete('archive-adhoc');
    await refresh(true);
  }

  function runView(d: RunDetailDTO, errHtml: string): string {
    const query = filters.text.trim().toLowerCase();
    const filtered = d.agents.filter((a) => (!filters.onlyActive || laneMustStayExpanded(a, d))
      && (!filters.provider || a.provider === filters.provider)
      && (!filters.role || a.role === filters.role)
      && (!query || a.id.toLowerCase().includes(query)));
    const expanded = expansions(d.run.id);
    const visible = new Set(filtered.filter((a) => laneMustStayExpanded(a, d) || expanded[a.id] === true).map((a) => a.id));
    const folded = filtered.filter((a) => !visible.has(a.id));
    const tl = buildTimeline(d, { includeAgents: visible });
    const ended = d.run.status === 'ended';
    const runById = new Map(state!.runs.map((item) => [item.id, item]));
    let phaseNumber = 1, phaseCursor: typeof d.run | undefined = d.run, phaseGuard = 0;
    while (phaseCursor.parentRunId && phaseGuard++ < 100) { phaseNumber++; phaseCursor = runById.get(phaseCursor.parentRunId); if (!phaseCursor) break; }
    const ending = runPhase(d.run) === 'ending';
    const pending = d.gates.filter((g) => g.status === 'pending');
    const isLead = d.run.canManage === true || state!.me === d.run.leadAgentId;
    const targets = d.agents.filter((a) => cleanupTarget(a, d));
    const uncleanedTargets = targets.filter((a) => !recordedCleanupStatus(a, d)
      && !['Archived', 'Deleted'].includes(cleanupResults.get(a.id) ?? ''));
    const writers = d.agents.filter((a) => safeWorkerProject(a, d));
    const writerCount = writers.length;
    const archivable = uncleanedTargets.filter((a) => (cleanupTarget(a, d)!.kind === 'project'
      ? typeof api.archiveProject === 'function' : typeof api.archiveSession === 'function'));
    const failedCleanups = targets.flatMap((agent) => {
      const failure = recordedCleanupFailure(agent, d);
      if (failure) return [{ agent, failure }];
      const result = cleanupResults.get(agent.id), action = cleanupFailureActions.get(agent.id), target = cleanupTarget(agent, d);
      return result?.startsWith('Error:') && action && target
        ? [{ agent, failure: { kind: target.kind, target: target.value, action, error: result.slice('Error:'.length).trim() } }] : [];
    });
    const repo = d.run.projectPath.split('/').filter(Boolean).at(-1) ?? 'repo';
    const endedActions = ended ? `<button data-act="download-report" data-id="${esc(d.run.id)}">Download report</button>${isLead
      ? !d.run.archived ? `<button class="primary" data-act="archive-run" data-id="${esc(d.run.id)}">Archive run</button>` : `<button data-act="unarchive-run" data-id="${esc(d.run.id)}">Unarchive</button>` : ''}` : '';
    const cleanupFailures = failedCleanups.map(({ agent, failure }) => {
        const supported = failure.action === 'archive'
          ? failure.kind === 'project' ? !!api.archiveProject : !!api.archiveSession
          : failure.kind === 'project' ? !!api.deleteProject : !!api.deleteSession;
        return `<div class="row"><span class="grow sub err">${esc(agent.id)}: ${esc(failure.error)}</span>${supported
          ? `<button data-act="${failure.action === 'delete' ? 'delete-project' : 'archive'}" data-id="${esc(agent.id)}">Retry</button>` : ''}</div>`;
      }).join('');
    const cleanupBody = `${ended && archivable.length ? `<div class="row"><button class="primary" data-act="archive-all"${cleanupPending.has('archive-all') ? ' disabled' : ''}>Archive all worker sessions</button></div>` : ''}
      ${ended && uncleanedTargets.length && !archivable.length ? `<div class="sub">Archive worker projects/sessions from the sidebar (${esc(repo)} → worktrees)</div>` : ''}
      ${cleanupResults.get('archive-all') ? `<div class="sub">${esc(cleanupResults.get('archive-all'))}</div>` : ''}
      ${isLead && writerCount ? `<div class="row"><button data-act="delete-branches"${cleanupPending.has('branches') ? ' disabled' : ''}>Delete merged branches</button></div>` : ''}
      ${cleanupResults.get('branches') ? `<div class="sub">${esc(cleanupResults.get('branches'))}</div>` : ''}${cleanupFailures}`;
    const cleanupMenu = isLead && (archivable.length || writerCount || uncleanedTargets.length || cleanupResults.has('archive-all') || cleanupResults.has('branches') || failedCleanups.length)
      ? `<details class="menu cleanup-menu" data-menu="cleanup"><summary>Cleanup</summary><div class="menu-panel">${cleanupBody}</div></details>` : '';
    const afterEnd = { ...d, run: { ...d.run, status: 'ended' as const } };
    const endArchivable = afterEnd.agents.some((a) => {
      const target = cleanupTarget(a, afterEnd);
      return target?.kind === 'project' ? typeof api.archiveProject === 'function' : !!target && typeof api.archiveSession === 'function';
    });
    const stoppedWorkers = d.agents.filter((a) => a.id !== d.run.leadAgentId && !['reported', 'merged', 'ended'].includes(a.status));
    const templateSummary = `<details style="padding:0 16px 8px"><summary>Templates (${state!.templates?.length ?? 0})</summary>${state!.templatesError ? `<div class="err">${esc(state!.templatesError)}</div>` : ''}${(state!.templates ?? [])
      .map((template) => `<div class="sub"><b>${esc(template.name)}</b> · ${esc(template.source)} · ${esc(template.description)}</div>`).join('')}</details>`;
    const pausedWorkers = stoppedWorkers.some((a) => a.status === 'paused');
    const stoppedWorkerList = stoppedWorkers.length ? `<div data-ending-workers>
      <div class="err"><b>Ending the run stops these workers${pausedWorkers ? '; paused workers will NOT auto-resume' : ''}.</b></div>
      ${stoppedWorkers.map((a) => `<div class="row" data-ending-worker="${esc(a.id)}">
        <b>${esc(a.id)}</b><span>${esc(a.role)} · ${esc(a.provider)}</span><span class="badge b-${esc(a.status)}">${esc(a.status)}</span>
        ${a.status === 'paused' && a.resumeAt ? `<span class="sub">auto-resume scheduled for ${esc(utcClock(a.resumeAt))}</span>` : ''}
      </div>`).join('')}</div>` : '';
    const endPanel = !controlsLocked(d.run) && isLead && endPanelRun === d.run.id ? `<div class="card" style="margin:0 16px 8px"><b>End run ${esc(d.run.id)}</b>
      <div class="sub">Choose cleanup to run after the collaboration ends.</div>
      ${stoppedWorkerList}
      ${d.agents.some((a) => a.worktreePath && a.status !== 'merged') ? '<label><input style="width:auto" type="checkbox" data-end-option="worktrees"> Delete unmerged worktrees</label>' : ''}
      ${endArchivable ? '<label><input style="width:auto" type="checkbox" data-end-option="archive"> Archive all worker sessions</label>' : ''}
      ${writerCount ? '<label><input style="width:auto" type="checkbox" data-end-option="branches"> Delete merged branches (safe only)</label>' : ''}
      <div class="row" style="margin-top:8px"><button class="danger" data-act="confirm-end" data-id="${esc(d.run.id)}">End run</button><button data-act="cancel-end">Cancel</button></div></div>` : '';
    const sessionRuns = state!.sessionRuns ?? [];
    const runSwitcher = sessionRuns.length > 1 ? sessionRuns.length < 4
      ? `<div class="run-switch" data-run-switch="segments"><span class="sub">Session runs:</span>${sessionRuns.map((run) =>
        `<button data-act="open-run" data-id="${esc(run.id)}" title="${esc(`Phase ${run.phase} · ${run.status}${run.archived ? ' · archived' : ''}`)}"${run.id === d.run.id ? ' disabled' : ''}>${esc(run.id)}${run.archived ? ' · archived' : ''}</button>`).join('')}</div>`
      : `<label class="run-switch sub" data-run-switch="select">Session runs: <select data-act="open-run">${sessionRuns.map((run) =>
        `<option value="${esc(run.id)}"${run.id === d.run.id ? ' selected' : ''}>${esc(run.id)} · Phase ${esc(run.phase)} · ${esc(run.status)}${run.archived ? ' · archived' : ''}</option>`).join('')}</select></label>` : '';
    const runStatus = ended ? '<span class="badge">ended</span>' : runPhaseBadge(d.run);
    const activeActions = ending ? '<span class="sub">The run is being ended; approvals and messages are disabled.</span>'
      : !ended && isLead ? `<button class="danger" data-act="end" data-id="${esc(d.run.id)}">End run</button>` : '';
    const adhoc = d.run.kind === 'adhoc';
    const kindBadge = adhoc ? runKindBadge(d.run) : '';
    const helper = firstWritableHelper(d);
    const writableNotice = helper && !writableNoticeSeen.has(d.run.id) ? `<div class="notice" data-writable-notice><span class="grow">
      可写 helper <b>${esc(helper.id)}</b> 在独立 worktree${helper.branch ? `（${esc(helper.branch)}）` : ''}中运行，不会直接改动 lead 工作区；合并仍需你在合并关卡中人工审批。</span>
      <button data-act="dismiss-writable-notice" data-id="${esc(d.run.id)}">知道了</button></div>` : '';
    const top = `<div class="top">${header()}
      <div class="run-bar"><div class="run-identity">${runSwitcher}<button data-act="back">All runs</button><b>${esc(d.run.id)}</b><span class="badge">Phase ${phaseNumber}</span>${kindBadge}${runStatus}${d.run.archived ? '<span class="badge">archived</span>' : ''}</div>
        <div class="run-actions">${endedActions}${activeActions}${cleanupMenu}</div></div>
      <div class="run-meta">
        <span class="meta-item meta-path"><span>path:</span><b title="${esc(d.run.projectPath)}">${esc(d.run.projectPath)}</b></span>
        <span class="meta-item"><span>merge:</span><b>${esc(d.run.mergeStrategy ?? 'local')}</b></span>
        <span class="meta-item"><span>caps:</span><b>${esc(capText(d.run.providerCaps))}</b></span>
        <span class="meta-item"><span>auto-handoff:</span><b>${esc(d.run.autoHandoffAfterMinutes == null ? 'off' : `${d.run.autoHandoffAfterMinutes}m`)}</b></span>
        ${d.run.parentRunId ? `<span class="meta-item"><span>parent:</span><b>${esc(d.run.parentRunId)}</b></span>` : ''}${d.run.template ? `<span class="meta-item"><span>template:</span><b>${esc(d.run.template)}</b></span>` : ''}
        ${d.run.usage ? `<span class="meta-item"><span>usage:</span><b>${esc(runUsageText(d.run.usage))}</b></span>` : ''}
      </div>${d.run.usage && d.run.budgetTokens != null ? `<div class="run-budget">${budgetHtml(d.run.usage, d.run.budgetTokens)}</div>` : ''}
      ${(d.run.warnedProviders ?? []).map((id) => providerSpec(id)).filter((spec) => spec.tosWarning)
        .map((spec) => `<div class="pending"><span class="grow"><b>${esc(spec.label)} risk:</b> ${esc(spec.tosWarning)}</span></div>`).join('')}
      ${adhoc ? '' : templateSummary}
      ${writableNotice}
      ${endPanel}
      ${pending.map((g) => `<div class="pending"><span class="grow">Waiting for you: <b>${g.kind === 'plan'
        ? `${adhoc ? 'upgrade-to-plan' : 'plan'} #${g.id} from ${esc(g.requestedBy)}` : g.kind === 'budget' ? `budget-exceeded ${adhoc ? 'delegation' : 'spawn'} (#${g.id})`
          : g.kind === 'session_access' ? `cross-session access confirmation (#${g.id})`
          : `merge ${esc(g.subjectAgent)} (#${g.id})${g.unreviewed ? ' · <span class="err">未经 agent 审查</span>' : ''}`}</b></span>
        <button class="primary" data-act="select" data-type="gate" data-id="${g.id}">Review</button></div>`).join('')}
      ${errHtml}</div>`;
    const older = state!.history && (state!.history.beforeEvent || state!.history.beforeMessage)
      ? '<div class="pad" style="text-align:center"><button data-act="load-older">Load older timeline</button></div>' : '';
    const mode = viewMode(d.run);
    const switcher = `<div class="timeline-tools view-switch" data-view-switch><span class="sub">View:</span>
      <button data-act="view-mode" data-mode="tree" aria-pressed="${mode === 'tree'}">会话树</button>
      <button data-act="view-mode" data-mode="timeline" aria-pressed="${mode === 'timeline'}">时间线</button></div>`;
    if (mode === 'tree') {
      return top + switcher + sessionTreeHtml(d, { overrides: treeFold(d.run.id), selectedId: selected?.type === 'agent' ? selected.id : null,
        me: state!.me, locked: controlsLocked(d.run), canManage: isLead, canAbort: state!.setup.capabilities?.sessionAbort === true }) + drawer(d);
    }
    return top + switcher + timelineToolbar(d) + older + timelineView(tl, d, folded) + drawer(d);
  }

  function timelineToolbar(d: RunDetailDTO): string {
    const providers = [...new Set(d.agents.map((a) => a.provider))].sort();
    const roles = [...new Set(d.agents.map((a) => a.role))].sort();
    const options = (values: string[], selectedValue: string) => values.map((value) =>
      `<option value="${esc(value)}"${value === selectedValue ? ' selected' : ''}>${esc(value)}</option>`).join('');
    return `<div class="timeline-tools" data-toolbar>
      <button data-act="active-filter">${filters.onlyActive ? 'Only active' : 'All agents'}</button>
      <label class="sub">Provider <select data-filter="provider"><option value="">all</option>${options(providers, filters.provider)}</select></label>
      <label class="sub">Role <select data-filter="role"><option value="">all</option>${options(roles, filters.role)}</select></label>
      <label class="sub">Agent <input data-filter="text" value="${esc(filters.text)}" placeholder="filter id"></label>
    </div>`;
  }

  function timelineView(tl: Timeline, d: RunDetailDTO, folded: AgentDTO[]): string {
    const width = Math.max(container.clientWidth, 360);
    const laneW = Math.max(150, Math.min(260, Math.floor((width - GUTTER) / tl.lanes.length)));
    const totalW = GUTTER + laneW * tl.lanes.length;
    const cx = (lane: number) => GUTTER + laneW * lane + laneW / 2;
    const ys: number[] = [];
    let y = 14;
    for (const r of tl.rows) { const h = r.kind === 'tick' ? TICK_H : ROW_H; ys.push(y + h / 2); y += h; }
    const height = Math.max(y + 24, 120);
    const agents = new Map(d.agents.map((a) => [a.id, a]));

    const heads = tl.lanes.map((l, i) => {
      const a = agents.get(l.id);
      const sel = selected?.type === 'agent' && selected.id === l.id;
      const canFold = !!a && !laneMustStayExpanded(a, d);
      return `<div class="lane-h ${state!.me === l.id ? 'me' : ''}" style="width:${laneW}px;${sel ? 'background:var(--card)' : ''}"
        ${l.id === USER_LANE ? '' : `data-act="select" data-type="agent" data-id="${esc(l.id)}"`}>
        <b style="color:${LANE_COLORS[i % LANE_COLORS.length]}">${l.depth ? '↳ ' : ''}${esc(l.label)}${state!.me === l.id ? ' · this session' : ''}</b>
        <div class="sub">${esc(l.sub)}</div>
        ${a ? `<span class="badge b-${esc(a.status)}">${a.busy ? '<span class="spin"></span> ' : ''}${esc(a.status)}</span>` : ''}
        ${a ? laneUsageHtml(a.usage) : ''}${canFold ? ` <button data-act="lane-collapse" data-id="${esc(a.id)}" title="Collapse lane">−</button>` : ''}</div>`;
    }).join('');

    const parts: string[] = [];
    // lane guides
    tl.lanes.forEach((_, i) => parts.push(`<line x1="${cx(i)}" y1="0" x2="${cx(i)}" y2="${height}" stroke="var(--line)" stroke-dasharray="2 4"/>`));
    // turn bars (an agent actively working)
    for (const b of tl.bars) {
      const y1 = ys[b.start] ?? 0;
      const y2 = b.end === null ? height - 8 : (ys[b.end] ?? y1);
      const h = Math.max(6, y2 - y1);
      if (b.kind === 'wait') {
        // The lead blocked in wait_for_agents: an outlined bar beside its turn bar.
        parts.push(`<rect x="${cx(b.lane) + 6}" y="${y1}" width="6" height="${h}" rx="3" fill="none" stroke="var(--accent)"
          stroke-dasharray="3 3" ${b.end === null ? 'class="pulse"' : ''}><title>${b.end === null ? 'waiting for workers' : 'waited for workers'}</title></rect>`);
        continue;
      }
      const color = b.ok ? LANE_COLORS[b.lane % LANE_COLORS.length] : 'var(--bad)';
      parts.push(`<rect x="${cx(b.lane) - 4}" y="${y1}" width="8" height="${h}" rx="4" fill="${color}" opacity=".45" ${b.end === null ? 'class="pulse"' : ''}>
        <title>${b.end === null ? 'working now' : 'turn'}</title></rect>`);
    }
    // rows
    tl.rows.forEach((r, i) => {
      const yy = ys[i];
      if (r.kind === 'tick') return;
      parts.push(`<text class="time" x="6" y="${yy + 4}">${esc(hms(r.ts))}</text>`);
      const isSel = selected && r.ref.type === selected.type && r.ref.id === selected.id;
      parts.push(r.kind === 'arrow' ? arrow(r, yy, cx, laneW, !!isSel) : node(r, yy, cx, laneW, !!isSel));
    });

    const summaries = folded.length ? `<div class="folded-lanes">${folded.map((a) => `<button class="folded-lane" data-act="lane-expand" data-type="agent" data-id="${esc(a.id)}">
      <b>${esc(a.id)}</b> <span class="sub">${esc(a.role)} · ${esc(a.provider)} · ${esc(a.status)} · ${esc(duration(a.usage.totalMs))}</span></button>`).join('')}</div>` : '';
    return `${summaries}<div class="scroll"><div style="width:${totalW}px">
      <div class="lanes"><div style="width:${GUTTER}px;flex:none"></div>${heads}</div>
      <svg width="${totalW}" height="${height}" viewBox="0 0 ${totalW} ${height}">
        <defs>${(['neutral', 'ok', 'accent', 'warn', 'error', 'muted'] as Tone[]).map((t) =>
          `<marker id="ah-${t}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0,0 L10,5 L0,10 z" fill="${toneColor(t)}"/></marker>`).join('')}</defs>
        ${parts.join('')}
      </svg></div></div>`;
  }

  const duration = (ms: number | null) => {
    if (ms === null) return 'duration unknown';
    const seconds = Math.max(0, Math.round(ms / 1000));
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    return `${minutes}m ${seconds % 60}s`;
  };

  function arrow(r: Extract<Row, { kind: 'arrow' }>, y: number, cx: (l: number) => number, laneW: number, sel: boolean) {
    const x1 = cx(r.from), x2 = cx(r.to);
    const dir = x2 >= x1 ? 1 : -1;
    const span = Math.abs(x2 - x1);
    const color = toneColor(r.tone);
    const label = clip(r.label, Math.max(12, Math.floor((span || laneW) / 6.6)));
    const lx = (x1 + x2) / 2;
    return `<g class="hit" data-act="select" data-type="${r.ref.type}" data-id="${r.ref.id}">
      <rect x="${Math.min(x1, x2)}" y="${y - 18}" width="${Math.max(span, 20)}" height="28" fill="transparent"/>
      <line x1="${x1 + dir * 6}" y1="${y}" x2="${x2 - dir * 6}" y2="${y}" stroke="${color}" stroke-width="${sel ? 2.5 : 1.5}"
        ${r.pending ? 'stroke-dasharray="5 4"' : ''} marker-end="url(#ah-${r.tone})"/>
      <circle cx="${x1}" cy="${y}" r="3" fill="${color}"/>
      <text x="${lx}" y="${y - 6}" text-anchor="middle" ${sel ? 'font-weight="600"' : ''}>${esc(label)}${r.pending ? ' (queued)' : ''}</text></g>`;
  }

  function node(r: Extract<Row, { kind: 'node' }>, y: number, cx: (l: number) => number, laneW: number, sel: boolean) {
    const x = cx(r.lane);
    const color = toneColor(r.tone);
    const shape = r.shape === 'diamond'
      ? `<path d="M${x},${y - 7} L${x + 7},${y} L${x},${y + 7} L${x - 7},${y} z" fill="${color}" ${r.tone === 'warn' ? 'class="pulse"' : ''}/>`
      : r.shape === 'square' ? `<rect x="${x - 5}" y="${y - 5}" width="10" height="10" rx="2" fill="${color}"/>`
        : `<circle cx="${x}" cy="${y}" r="5" fill="${color}"/>`;
    return `<g class="hit" data-act="select" data-type="${r.ref.type}" data-id="${r.ref.id}">
      <rect x="${x - 10}" y="${y - 12}" width="${laneW * 1.4}" height="24" fill="transparent"/>${shape}
      <text x="${x + 12}" y="${y + 4}" fill="${color}" ${sel ? 'font-weight="600"' : ''}>${esc(clip(r.label, Math.floor((laneW * 1.4) / 6.6)))}</text></g>`;
  }

  // ── details drawer ───────────────────────────────────────────────
  function drawer(d: RunDetailDTO): string {
    if (!selected) return `<div class="drawer sub">Click an arrow, a node or a lane header for details.</div>`;
    const ended = controlsLocked(d.run); // ending runs take no decisions or messages either
    const close = '<button data-act="close">Close</button>';
    if (selected.type === 'agent') {
      const a = d.agents.find((x) => x.id === selected!.id);
      return a ? `<div class="drawer">${agentDetail(a, ended, close)}</div>` : '';
    }
    if (selected.type === 'gate') {
      const g = d.gates.find((x) => x.id === selected!.id);
      return g ? `<div class="drawer">${gateDetail(g, ended, close)}</div>` : '';
    }
    if (selected.type === 'message') {
      const m = d.messages.find((x) => x.id === selected!.id);
      if (!m) return '';
      return `<div class="drawer"><div class="row"><b class="grow">${esc(m.from ?? 'You')} → ${esc(m.to)} · ${esc(m.kind)}</b>
        <span class="sub">${esc(new Date(m.createdAt).toLocaleString())}${m.deliveredAt ? ` · delivered ${esc(hms(m.deliveredAt))}` : m.state === 'dispatching' ? ' · delivering' : m.state === 'cancelled' ? ' · cancelled' : ' · queued'}${m.attempts > 1 ? ` · ${m.attempts} attempts` : ''}</span>${close}</div>
        <pre>${esc(m.body)}</pre></div>`;
    }
    const e = d.events.find((x) => x.id === selected!.id);
    return e ? `<div class="drawer"><div class="row"><b class="grow">${esc(e.type)}${e.agentId ? ` · ${esc(e.agentId)}` : ''}</b>
      <span class="sub">${esc(new Date(e.createdAt).toLocaleString())}</span>${close}</div><pre>${esc(JSON.stringify(e.data, null, 2))}</pre></div>` : '';
  }

  function gateDetail(g: GateDTO, ended: boolean, close: string): string {
    const title = g.kind === 'plan' ? `Plan #${g.id} from ${esc(g.requestedBy)}`
      : g.kind === 'budget' ? `Budget exceeded · allow one spawn? (#${g.id})`
      : g.kind === 'session_access' ? `Cross-session access confirmation (#${g.id})`
      : g.mergeStrategy === 'pull_request'
        ? `Publish PR for ${esc(g.subjectAgent)} (#${g.id})` : `Merge ${esc(g.subjectAgent)} into the lead branch (#${g.id})`;
    const unreviewed = g.kind === 'merge' && g.unreviewed === true;
    const reviewBtn = g.reviewProvider
      ? `<button data-act="gate-review" data-id="${g.id}">先让 ${esc(g.reviewProvider)} 审查</button>`
      : '<button data-act="gate-review" disabled title="没有可用的审查 provider">先让其他 provider 审查</button><span class="sub">无可用审查 provider</span>';
    const banner = unreviewed ? `<div class="unreviewed" data-unreviewed-gate="${g.id}"><b class="err">⚠ 未经 agent 审查</b>
      <div class="sub">这个可写 helper 的改动没有经过任何 agent 审查。请先查看下面的完整 diff。</div>
      </div>` : '';
    const dirty = g.kind === 'merge' && g.leadDirty === true && g.status === 'pending'
      ? '<div class="err" data-lead-dirty><b>lead 工作区存在未提交改动</b>：合并前请先提交或暂存，否则合并可能失败或混入无关改动。</div>' : '';
    const commentCount = (inlineCommentsByGate.get(g.id) ?? []).length;
    const reqChangesBtn = g.kind === 'merge'
      ? `<button data-act="request-changes" data-id="${g.id}" data-comment-btn="${g.id}"${commentCount === 0 ? ' hidden' : ''}>Request changes (${commentCount} comment${commentCount === 1 ? '' : 's'})</button>`
      : '';
    const actions = g.status === 'pending' && !ended && unreviewed
      ? `<textarea data-draft="gate-${g.id}" placeholder="Comment (optional; sent to the lead)"></textarea>
        <div class="row" style="margin-top:6px"><button class="primary" data-act="approve" data-id="${g.id}">直接合并</button>
        ${reviewBtn}${reqChangesBtn}<button class="danger" data-act="reject" data-id="${g.id}">Reject</button></div>`
      : g.status === 'pending' && !ended
      ? `<textarea data-draft="gate-${g.id}" placeholder="Comment (optional; sent to the lead)"></textarea>
        <div class="row" style="margin-top:6px"><button class="primary" data-act="approve" data-id="${g.id}">${g.mergeStrategy === 'pull_request' ? 'Publish PR' : 'Approve'}</button>
        ${reqChangesBtn}<button class="danger" data-act="reject" data-id="${g.id}">Reject</button></div>`
      : `<div class="sub">Decision: <span class="badge b-${esc(g.status)}">${esc(g.status)}</span>${g.comment ? ` — ${esc(g.comment)}` : ''}</div>`;
    const rounds = g.snapshot?.reviews?.length ? `<h3>Review rounds</h3>${g.snapshot.reviews.map((r) => `<div class="file"><span>round ${r.round}</span><span class="badge b-${r.status === 'passed' ? 'approved' : r.status === 'blocked' || r.status === 'failed' ? 'rejected' : r.status}">${esc(r.verdict ?? r.status)}</span><span class="path">${esc(r.provider)}${r.reviewerAgent ? ` · ${esc(r.reviewerAgent)}` : ''}</span></div>${r.findings.map((f) => `<div class="sub">[${esc(f.severity)}] ${esc(f.file)}${f.line ? `:${f.line}` : ''}: ${esc(f.problem)} — ${esc(f.fix)}</div>`).join('')}`).join('')}${g.snapshot.skipReviewReason ? `<div class="sub">Review skipped: ${esc(g.snapshot.skipReviewReason)}</div>` : ''}` : '';
    const verifyHtml = g.snapshot?.verification ? `<div class="cad${api.context.theme === 'dark' ? ' cad-dark' : ''}">${verifyBannerHtml(g.snapshot.verification)}</div>` : '';
    const review = g.snapshot ? `<div class="sub">Reviewed worker ${esc(g.snapshot.workerHead.slice(0, 10))} · base ${esc(g.snapshot.mergeBase.slice(0, 10))}</div>
      ${verifyHtml}
      <div class="files">${g.snapshot.files.map((f) => `<div class="file"><span>${esc(f.status)}</span><span class="path">${f.oldPath ? `${esc(f.oldPath)} → ` : ''}${esc(f.path)}</span>${f.binary
        ? '<span>binary</span>' : `<span class="plus">+${f.additions ?? 0}</span><span class="minus">-${f.deletions ?? 0}</span>`}</div>`).join('')}</div>
      ${rounds}<details data-diff="${g.id}"${unreviewed && g.status === 'pending' ? ' data-auto-open' : ''}><summary>View diff${g.snapshot.diffTruncated ? ' (truncated at 200 KB)' : ''}</summary></details>` : '';
    const worker = g.kind === 'merge' ? state?.current?.agents.find((a) => a.id === g.subjectAgent) : undefined;
    const cleanup = g.status === 'approved' && worker?.status === 'merged' ? workspaceActions(worker) : '';
    return `<div class="row"><b class="grow">${title}</b>${close}</div>${banner}${dirty}<pre>${esc(g.payload)}</pre>${review}${actions}${cleanup}`;
  }

  function agentDetail(a: AgentDTO, ended: boolean, close: string): string {
    const canMsg = !ended && a.status !== 'merged' && a.status !== 'ended';
    const cleanup = state?.current && cleanupTarget(a, state.current) ? workspaceActions(a) : '';
    const canAbort = state?.setup.capabilities?.sessionAbort === true;
    return `<div class="row"><b class="grow">${esc(a.id)} <span class="sub">${esc(a.role)} · ${esc(a.provider)}</span>
        <span class="badge b-${esc(a.status)}">${esc(a.status)}</span>
        ${a.needsInput ? '<span class="badge b-pending" data-needs-input="1">Needs you</span>' : ''}</b>
        ${a.appSessionId ? `<button data-act="go" data-id="${esc(a.appSessionId)}">Go to session</button>
          <button data-act="newtab" data-id="${esc(a.appSessionId)}">Open ↗</button>` : ''}${close}</div>
      ${a.needsInput ? `<div class="pending" data-needs-input-banner><span class="grow"><b>Waiting for your approval</b> in this worker's CloudCLI session.</span>${a.appSessionId ? `<button class="primary" data-act="go" data-id="${esc(a.appSessionId)}">Open session</button>` : ''}</div>` : ''}
      <div class="sub">${esc(a.cwd)}${a.branch ? ` · ${esc(a.branch)}` : ''}</div>
      ${drawerUsageHtml(a.usage)}
      ${a.pullRequest ? `<div class="card sub"><b>PR #${a.pullRequest.number}</b> · ${esc(a.pullRequest.state ?? 'unknown')} · mergeable ${esc(a.pullRequest.mergeable ?? 'unknown')} · merge state ${esc(a.pullRequest.mergeStateStatus ?? 'unknown')}<br>
        ${httpsUrl(a.pullRequest.url) ? `<a href="${esc(a.pullRequest.url)}">${esc(a.pullRequest.url)}</a>` : esc(a.pullRequest.url)}<br>head ${esc(a.pullRequest.headSha)} → ${esc(a.pullRequest.base)} · remote ${esc(a.pullRequest.remote)}
        <details><summary>CI checks (${a.pullRequest.checks.length})</summary><pre>${esc(JSON.stringify(a.pullRequest.checks, null, 2))}</pre></details>
        ${!ended ? `<button data-act="pr-status" data-id="${esc(a.id)}">Refresh PR status</button>` : ''}</div>` : ''}
      ${a.lastError ? `<div class="err sub">${esc(a.lastError)}</div>` : ''}
      ${a.task ? `<h3>Task</h3><pre>${esc(a.task)}</pre>` : ''}
      ${a.result ? `<h3>Result summary</h3><pre>${esc(a.result)}</pre>
        ${a.resultVerification ? `<div class="sub"><b>Verification:</b> ${esc(a.resultVerification)}</div>` : ''}
        ${a.resultOpenIssues ? `<div class="sub"><b>Open issues:</b> ${esc(a.resultOpenIssues)}</div>` : ''}
        ${a.resultFiles?.length ? `<div class="sub"><b>Files:</b> ${esc(a.resultFiles.join(', '))}</div>` : ''}
        ${fullResults.has(a.id) ? `<details open><summary>Full text</summary><pre>${esc(fullResults.get(a.id))}</pre></details>`
          : `<button data-act="load-result" data-id="${esc(a.id)}">Load full text</button>`}` : ''}
      ${agentGateDiff(a)}
      ${(state?.current?.reviews ?? []).filter((r) => r.subjectWorker === a.id).map((r) => `<div class="sub">Review round ${r.round} · ${esc(r.verdict ?? r.status)}</div>`).join('')}
      ${a.status === 'interrupted' ? '<div class="sub">Interrupted (a broker restart, or its auto-resume was cancelled). Resume it in its session, send it a message, or end it.</div>' : ''}
      ${!ended ? resumeRow(a) : ''}
      ${canMsg ? `<div class="row" style="margin-top:8px"><input class="grow" style="width:auto" data-draft="msg-${esc(a.id)}" placeholder="Message ${esc(a.id)}…">
        <button data-act="msg" data-id="${esc(a.id)}">Send</button></div>` : ''}
      ${canMsg && a.role !== 'lead' && a.busy && canAbort ? `<div class="row" style="margin-top:8px"><span class="grow sub">This worker has a turn in progress.</span>
        <button data-act="abort-agent" data-id="${esc(a.id)}">Stop turn</button>
        <button class="danger" data-act="end-agent" data-id="${esc(a.id)}" data-abort="1" data-wt="${a.worktreePath ? '1' : ''}">Abort &amp; End</button></div>` : ''}
      ${canMsg && a.role !== 'lead' && !a.busy ? `<div class="row" style="margin-top:8px"><span class="grow sub">Ending frees its worker slot; it stops receiving messages.</span>
        <button class="danger" data-act="end-agent" data-id="${esc(a.id)}" data-wt="${a.worktreePath ? '1' : ''}">End agent</button></div>` : ''}${cleanup}`;
  }

  /** The newest merge gate snapshot of a worker, as a lazily mounted diff (the drawer of a session tree node). */
  function agentGateDiff(a: AgentDTO): string {
    const gate = [...(state?.current?.gates ?? [])].reverse().find((g) => g.kind === 'merge' && g.subjectAgent === a.id && g.snapshot);
    if (!gate?.snapshot) return '';
    return `<h3>Diff (merge gate #${gate.id} · ${esc(gate.status)})</h3>${gate.unreviewed ? '<div class="sub err">未经 agent 审查</div>' : ''}
      <details data-diff="${gate.id}"><summary>View diff${gate.snapshot.diffTruncated ? ' (truncated at 200 KB)' : ''}</summary></details>
      ${gate.status === 'pending' ? `<button data-act="select" data-type="gate" data-id="${gate.id}">Open merge gate</button>` : ''}`;
  }

  /** Resume controls (see toolCards.resumeControls): Resume for failed/interrupted, Resume now / Cancel for paused. */
  function resumeRow(a: AgentDTO): string {
    if (a.role === 'lead' || a.busy || !['paused', 'error', 'interrupted'].includes(a.status)) return '';
    const dis = cleanupPending.has(`resume-${a.id}`) ? ' disabled' : '';
    const result = cleanupResults.get(`resume-${a.id}`);
    const paused = a.status === 'paused';
    return `<div class="row" style="margin-top:8px"><span class="grow sub">${paused
      ? `Paused by a provider ${esc(a.pauseReason ?? 'limit')}; it resumes by itself in its own session at ${esc(utcClock(a.resumeAt))}. It keeps its worker slot.`
      : 'Continue it in its own session: it is told its turn was interrupted and checks its work before going on.'}</span>
      <button class="primary" data-act="resume" data-id="${esc(a.id)}"${dis}>${paused ? 'Resume now' : 'Resume'}</button>
      ${paused ? `<button data-act="cancel-resume" data-id="${esc(a.id)}"${dis}>Cancel auto-resume</button>` : ''}
      ${result ? `<span class="sub ${result.startsWith('Error:') ? 'err' : ''}">${esc(result)}</span>` : ''}</div>`;
  }

  function workspaceActions(a: AgentDTO): string {
    const target = state?.current ? cleanupTarget(a, state.current) : null;
    if (!target) return '';
    const archive = target.kind === 'project' ? typeof api.archiveProject === 'function' : typeof api.archiveSession === 'function';
    const del = target.kind === 'project' ? typeof api.deleteProject === 'function' : typeof api.deleteSession === 'function';
    const repo = state?.current?.run.projectPath.split('/').filter(Boolean).at(-1) ?? 'repo';
    const result = cleanupResults.get(a.id);
    const recorded = state?.current ? recordedCleanupStatus(a, state.current) : null;
    const failure = state?.current ? recordedCleanupFailure(a, state.current) : null;
    const failureAction = failure?.action ?? cleanupFailureActions.get(a.id);
    const retrySupported = failureAction === 'archive' ? archive : failureAction === 'delete' ? del : false;
    const status = recorded === 'deleted' || result === 'Deleted' ? 'deleted'
      : recorded === 'archived' || result === 'Archived' ? 'archived' : null;
    const disabled = cleanupPending.has(a.id) ? ' disabled' : '';
    const feedback = status === 'deleted' ? 'Deleted'
      : result && result !== 'Archived' && result !== 'Deleted' ? result : status === 'archived' ? 'Archived' : '';
    const retry = failureAction && retrySupported && status !== 'deleted'
      ? `<button class="${failureAction === 'delete' ? 'danger' : 'primary'}" data-act="${failureAction === 'delete' ? 'delete-project' : 'archive'}" data-id="${esc(a.id)}"${disabled}>Retry</button>` : '';
    return `<div class="row" style="margin-top:8px">${retry || (archive && !status ? `<button class="primary" data-act="archive" data-id="${esc(a.id)}"${disabled}>Archive worker session</button>` : '')}
      ${!retry && del && status !== 'deleted' ? `<button class="danger" data-act="delete-project" data-id="${esc(a.id)}"${disabled}>Delete</button>` : ''}
      ${!status && !archive && !del ? `<span class="sub">Archive it from the sidebar${target.kind === 'project' ? ` (the project is under ${esc(repo)} → worktrees)` : ''}</span>` : ''}
      ${feedback || failure ? `<span class="sub ${feedback.startsWith('Error:') || failure ? 'err' : ''}">${esc(feedback || `Error: ${failure!.error}`)}</span>` : ''}</div>`;
  }

  async function recordCleanupFailure(a: AgentDTO, target: { kind: 'project' | 'session'; value: string },
    action: 'archive' | 'delete', message: string) {
    await api.rpc('POST', `runs/${a.runId}/workspaces/event`, {
      agentId: a.id, type: 'workspace_cleanup_failed', kind: target.kind, target: target.value, action, error: message,
    });
  }

  async function cleanWorkspace(a: AgentDTO, action: 'archive' | 'delete', detail = state?.current): Promise<boolean> {
    const d = detail;
    const target = d ? cleanupTarget(a, d) : null;
    if (!d || !target || cleanupPending.has(a.id)) return false;
    cleanupPending.add(a.id);
    render();
    try {
      const result = await Promise.resolve().then(() => action === 'archive'
        ? target.kind === 'project' ? api.archiveProject!(target.value) : api.archiveSession!(target.value)
        : target.kind === 'project' ? api.deleteProject!(target.value) : api.deleteSession!(target.value));
      if (result && typeof result === 'object' && 'ok' in result && !(result as { ok: boolean }).ok) {
        const message = String((result as { error?: unknown }).error ?? 'cleanup failed');
        cleanupResults.set(a.id, `Error: ${message}`);
        cleanupFailureActions.set(a.id, action);
        try { await recordCleanupFailure(a, target, action, message); } catch { /* keep the host failure retryable */ }
        return false;
      } else {
        cleanupResults.set(a.id, action === 'archive' ? 'Archived' : 'Deleted');
        cleanupFailureActions.delete(a.id);
        void Promise.resolve().then(() => api.rpc('POST', `runs/${a.runId}/workspaces/event`, {
          agentId: a.id, type: action === 'archive' ? 'workspace_archived' : 'workspace_deleted', kind: target.kind,
        })).catch(() => undefined);
        return true;
      }
    } catch (e) {
      const message = (e as Error).message;
      cleanupResults.set(a.id, `Error: ${message}`);
      cleanupFailureActions.set(a.id, action);
      try { await recordCleanupFailure(a, target, action, message); } catch { /* keep the actionable host error visible */ }
      return false;
    }
    finally { cleanupPending.delete(a.id); render(); }
  }

  async function archiveAll(d: RunDetailDTO) {
    const targets = d.agents.filter((a) => {
      const target = cleanupTarget(a, d);
      const supported = target?.kind === 'project' ? !!api.archiveProject : target?.kind === 'session' ? !!api.archiveSession : false;
      return supported && !recordedCleanupStatus(a, d) && !['Archived', 'Deleted'].includes(cleanupResults.get(a.id) ?? '');
    });
    if (!targets.length || cleanupPending.has('archive-all')) return;
    cleanupPending.add('archive-all');
    cleanupResults.set('archive-all', 'Archiving worker sessions…');
    render();
    const outcomes = await Promise.all(targets.map((a) => cleanWorkspace(a, 'archive', d)));
    const ok = outcomes.filter(Boolean).length;
    const failed = targets.filter((_, index) => !outcomes[index]).map((agent) => agent.id);
    cleanupResults.set('archive-all', `Archive all: ${ok} archived${failed.length ? `; failed: ${failed.join(', ')}` : ''}.`);
    cleanupPending.delete('archive-all');
    render();
  }

  const branchResultText = (result: unknown) => {
    const value = result as { deleted?: unknown[]; skipped?: { branch?: unknown; reason?: unknown }[] };
    const skipped = Array.isArray(value?.skipped) ? value.skipped : [];
    return `deleted ${Array.isArray(value?.deleted) ? value.deleted.length : 0}${skipped.length
      ? `; skipped: ${skipped.map((x) => `${String(x.branch ?? '?')} — ${String(x.reason ?? 'unknown reason')}`).join('; ')}` : ''}`;
  }

  // ── events ───────────────────────────────────────────────────────
  const onClick = (ev: Event) => {
    const el = (ev.target as Element).closest<HTMLElement | SVGElement>('[data-act]');
    if (!el || !root.contains(el)) return;
    if (el instanceof HTMLSelectElement) return;
    const ds = (el as HTMLElement).dataset;
    const id = ds.id ?? '';
    switch (ds.act) {
      case 'open-run': selectedRun = id; allRuns = false; selected = null; firstPaint = true; notificationDeduper.reset(); void refresh(true); break;
      case 'back': selectedRun = null; allRuns = true; selected = null; notificationDeduper.reset(); void refresh(true); break;
      case 'show-archived': showArchived = (ev.target as HTMLInputElement).checked; void refresh(true); break;
      case 'active-filter': filters.onlyActive = !filters.onlyActive; render(); break;
      case 'lane-expand':
        if (state?.current) { saveExpansion(state.current.run.id, id, true); selected = { type: 'agent', id }; render(); }
        break;
      case 'lane-collapse':
        if (state?.current) { saveExpansion(state.current.run.id, id, false); render(); }
        break;
      case 'load-older': void loadOlder().catch((e) => { error = (e as Error).message; render(); }); break;
      case 'load-result':
        el.setAttribute('disabled', '');
        void api.rpc('GET', `agents/${encodeURIComponent(id)}/result`).then((value) => {
          const result = value as { details?: unknown; summary?: unknown };
          fullResults.set(id, String(result.details ?? result.summary ?? '(none)'));
          render();
        }, (e) => { error = (e as Error).message; render(); });
        break;
      case 'select':
        selected = ds.type === 'agent' ? { type: 'agent', id } : { type: ds.type as Ref['type'], id: Number(id) } as Ref;
        render();
        break;
      case 'close': selected = null; render(); break;
      case 'view-mode':
        if (state?.current && (ds.mode === 'tree' || ds.mode === 'timeline')) { viewModes.set(state.current.run.id, ds.mode); render(); }
        break;
      case 'tree-toggle':
        if (state?.current) { treeFold(state.current.run.id)[id] = ds.expanded !== '1'; render(); }
        break;
      case 'abort-agent':
        if (!confirm(`Abort ${id}'s running turn?`)) return;
        void act(() => api.rpc('POST', `agents/${encodeURIComponent(id)}/abort`, {}));
        break;
      case 'tree-end': {
        const abort = ds.abort === '1';
        if (!confirm(abort ? `中止 ${id} 当前轮次并结束它？槽位将被释放。` : `停止接收 ${id} 的结果？它会被结束并释放槽位；正在进行的轮次不会被中止。`)) return;
        void act(() => api.rpc('POST', `agents/${encodeURIComponent(id)}/end`, { removeWorktree: false, ...(abort ? { abort: true } : {}) }));
        break;
      }
      case 'tree-abandon':
        if (!confirm(`放弃 ${id} 的未合并改动并释放槽位？worktree 与分支会保留，可稍后手动清理。`)) return;
        void act(() => api.rpc('POST', `agents/${encodeURIComponent(id)}/end`, { removeWorktree: false }));
        break;
      case 'gate-review':
        el.setAttribute('disabled', '');
        void act(() => api.rpc('POST', `gates/${id}/review`, {}));
        break;
      case 'dismiss-writable-notice':
        writableNoticeSeen.add(id); saveSeenNotices([...writableNoticeSeen]); render();
        break;
      case 'archive-adhoc': void archiveAdhocRuns(); break;
      case 'notifications': {
        const checkbox = el as HTMLInputElement;
        if (!checkbox.checked) {
          notificationsEnabled = false;
          saveNotificationOptIn(safeStorage(), false);
          render();
          break;
        }
        void (async () => {
          let permission: NotificationPermission = 'denied';
          try {
            if (typeof Notification !== 'undefined') permission = Notification.permission === 'default'
              ? await Notification.requestPermission() : Notification.permission;
          } catch {
            permission = 'denied';
          } finally {
            // A rejected requestPermission() still re-renders, which unchecks the box.
            notificationsEnabled = permission === 'granted';
            saveNotificationOptIn(safeStorage(), notificationsEnabled);
            if (!notificationsEnabled) error = 'Browser notifications were not enabled (permission denied or unavailable).';
            render();
          }
        })();
        break;
      }
      case 'provider-toggle': {
        const checkbox = el as HTMLInputElement;
        const provider = ds.provider;
        if (!provider) break;
        checkbox.disabled = true;
        void act(() => api.rpc('PUT', 'config', { providersEnabled: { [provider]: checkbox.checked } }));
        break;
      }
      case 'approve':
      case 'reject': {
        const comment = drafts.get(`gate-${id}`) ?? '';
        el.setAttribute('disabled', '');
        void act(() => api.rpc('POST', `gates/${id}`, { approve: ds.act === 'approve', comment })).then(() => drafts.delete(`gate-${id}`));
        break;
      }
      case 'request-changes': {
        const gateNum = Number(id);
        const comments = inlineCommentsByGate.get(gateNum) ?? [];
        if (!comments.length) break;
        const summary = (drafts.get(`gate-${id}`) ?? '').trim() || null;
        el.setAttribute('disabled', '');
        void act(async () => {
          await api.rpc('POST', `gates/${gateNum}/request-changes`, {
            comments: comments.map((c) => ({ file: c.file, line: c.line, comment: c.comment })),
            summary,
          });
          inlineCommentsByGate.delete(gateNum);
          drafts.delete(`gate-${id}`);
        });
        break;
      }
      case 'trust-command': {
        const idx = Number(ds.idx);
        const prompt = state?.pendingTrust?.[idx];
        if (!prompt) break;
        el.setAttribute('disabled', '');
        void act(() => api.rpc('POST', 'trusted-commands', {
          repoKey: prompt.repoKey, kind: prompt.kind, commandHash: prompt.commandHash, command: prompt.command,
        }));
        break;
      }
      case 'dismiss-trust': {
        const idx = Number(ds.idx);
        const prompt = state?.pendingTrust?.[idx];
        if (!prompt) break;
        el.setAttribute('disabled', '');
        void act(() => api.rpc('POST', 'trusted-commands/dismiss', {
          repoKey: prompt.repoKey, kind: prompt.kind, commandHash: prompt.commandHash,
        }));
        break;
      }
      case 'msg': {
        const body = (drafts.get(`msg-${id}`) ?? '').trim();
        if (!body) return;
        void act(async () => {
          const r = (await api.rpc('POST', `agents/${id}/messages`, { body })) as { note?: string };
          if (r?.note) error = r.note; // shown in the error banner: queued, waiting for a worker slot
        }).then(() => drafts.delete(`msg-${id}`));
        break;
      }
      case 'end': {
        if (state?.me !== state?.current?.run.leadAgentId) break;
        endPanelRun = id;
        render();
        break;
      }
      case 'cancel-end': endPanelRun = null; render(); break;
      case 'confirm-end': {
        const current = state?.current;
        if (!current || state?.me !== current.run.leadAgentId || current.run.id !== id) break;
        const checked = (name: string) => root.querySelector<HTMLInputElement>(`[data-end-option="${name}"]`)?.checked === true;
        const removeWorktrees = checked('worktrees');
        const archive = checked('archive');
        const branches = checked('branches');
        endPanelRun = null;
        void act(async () => {
          await api.rpc('POST', `runs/${id}/end`, { removeWorktrees });
          if (archive) await archiveAll({ ...current, run: { ...current.run, status: 'ended' } });
          if (branches) {
            const result = await api.rpc('POST', `runs/${id}/branches/delete-merged`, { agentId: state!.me });
            cleanupResults.set('branches', branchResultText(result));
          }
        });
        break;
      }
      case 'archive': {
        const a = state?.current?.agents.find((x) => x.id === id);
        const target = a && state?.current ? cleanupTarget(a, state.current) : null;
        const supported = target?.kind === 'project' ? !!api.archiveProject : target?.kind === 'session' ? !!api.archiveSession : false;
        if (a && target && supported) void cleanWorkspace(a, 'archive');
        break;
      }
      case 'delete-project': {
        const a = state?.current?.agents.find((x) => x.id === id);
        const target = a && state?.current ? cleanupTarget(a, state.current) : null;
        const supported = target?.kind === 'project' ? !!api.deleteProject : target?.kind === 'session' ? !!api.deleteSession : false;
        if (!a || !target || !supported) break;
        if (confirm(`Delete worker ${target.kind} ${a.id} (${target.value})? Its sessions and transcripts will be permanently removed.`)) void cleanWorkspace(a, 'delete');
        break;
      }
      case 'archive-all': {
        if (state?.current) void archiveAll(state.current);
        break;
      }
      case 'archive-run': {
        const d = state?.current;
        if (!d || !(d.run.canManage || state?.me === d.run.leadAgentId)) break;
        void act(async () => { await archiveAll(d); await api.rpc('POST', `runs/${d.run.id}/archive`, { agentId: state!.me }); });
        break;
      }
      case 'unarchive-run': if (state?.current && (state.current.run.canManage || state.me === state.current.run.leadAgentId)) void act(() => api.rpc('POST', `runs/${id}/unarchive`, { agentId: state!.me })); break;
      case 'download-report': {
        void api.rpc('GET', `runs/${id}/report`).then((result) => {
          const report = String((result as { report?: unknown }).report ?? '');
          const url = URL.createObjectURL(new Blob([report], { type: 'text/markdown' }));
          const link = document.createElement('a'); link.href = url; link.download = `coagent-${id}.md`; link.click(); URL.revokeObjectURL(url);
        }, (e) => { error = (e as Error).message; render(); });
        break;
      }
      case 'delete-branches': {
        const d = state?.current;
        if (!d || !(d.run.canManage || state?.me === d.run.leadAgentId) || cleanupPending.has('branches')) break;
        cleanupPending.add('branches'); render();
        void act(async () => {
          const result = await api.rpc('POST', `runs/${d.run.id}/branches/delete-merged`, { agentId: state!.me });
          cleanupResults.set('branches', branchResultText(result));
        }).finally(() => { cleanupPending.delete('branches'); render(); });
        break;
      }
      case 'resume':
      case 'cancel-resume': {
        const key = `resume-${id}`;
        if (cleanupPending.has(key)) break;
        cleanupPending.add(key); render();
        void act(async () => {
          const r = (await api.rpc('POST', `agents/${encodeURIComponent(id)}/${ds.act}`, {})) as { text?: string };
          cleanupResults.set(key, r?.text ?? 'Done');
        }).finally(() => { cleanupPending.delete(key); render(); });
        break;
      }
      case 'pr-status': {
        void act(() => api.rpc('POST', `agents/${encodeURIComponent(id)}/pr-status`, {}));
        break;
      }
      case 'end-agent': {
        const abort = ds.abort === '1';
        if (!confirm(abort ? `Abort ${id}'s running turn and end it? It stops receiving messages and frees its worker slot.` : `End ${id}? It stops receiving messages and frees its worker slot.`)) return;
        const removeWorktree = ds.wt === '1' && confirm(`Also delete the unmerged worktree of ${id}? (Its branch is kept.)`);
        void act(() => api.rpc('POST', `agents/${id}/end`, { removeWorktree, ...(abort ? { abort: true } : {}) }));
        break;
      }
      case 'setup': {
        const apiKey = (drafts.get('apikey') ?? '').trim();
        if (!apiKey) return;
        void act(async () => {
          const proof = await api.rpc('GET', 'setup/nonce') as { nonce?: string };
          await api.rpc('POST', 'setup', { apiKey, nonce: proof.nonce });
        }).then(() => drafts.delete('apikey'));
        break;
      }
      case 'diagnostics':
        diagnosticsOpen = !diagnosticsOpen;
        diagnostics = null;
        render();
        if (diagnosticsOpen) void api.rpc('GET', 'diagnostics').then((value) => { diagnostics = value; render(); }, (e) => { error = (e as Error).message; render(); });
        break;
      case 'register':
        if (!confirm(`Register CoAgent as a user-level MCP server for ${providerLabels}, plus the CoAgent skills?`)) return;
        void act(() => api.rpc('POST', 'registration', { action: 'register' }));
        break;
      case 'unregister':
        if (!confirm(`Unregister the CoAgent MCP server from ${providerLabels}, plus the CoAgent skills? Active sessions may keep their existing tools until restarted.`)) return;
        void act(() => api.rpc('POST', 'registration', { action: 'unregister' }));
        break;
      case 'newtab': window.open(`/session/${encodeURIComponent(id)}`, '_blank', 'noopener'); break;
      case 'go':
        // Navigates the host SPA (React Router listens to popstate).
        history.pushState({}, '', `/session/${encodeURIComponent(id)}`);
        window.dispatchEvent(new PopStateEvent('popstate'));
        break;
    }
  };
  root.addEventListener('click', onClick);
  const onFilter = (ev: Event) => {
    const el = ev.target as HTMLInputElement | HTMLSelectElement;
    if (ev.type === 'change' && el instanceof HTMLSelectElement && el.dataset.act === 'open-run') {
      selectedRun = el.value; allRuns = false; selected = null; firstPaint = true; notificationDeduper.reset(); el.blur(); void refresh(true);
      return;
    }
    if (ev.type === 'change' && el.dataset.setting) { void saveSetting(el.dataset.setting, el.value); return; }
    const filter = el.dataset.filter as 'provider' | 'role' | 'text' | undefined;
    if (!filter) return;
    filters[filter] = el.value;
    render(true);
    if (filter === 'text') {
      const input = root.querySelector<HTMLInputElement>('[data-filter="text"]');
      input?.focus();
      input?.setSelectionRange(input.value.length, input.value.length);
    }
  };
  root.addEventListener('change', onFilter);
  root.addEventListener('input', onFilter);
  const onToggle = (ev: Event) => {
    const el = ev.target as HTMLDetailsElement;
    if (el.matches('details[data-menu]')) {
      const key = el.dataset.menu!;
      if (el.open) openMenus.add(key); else openMenus.delete(key);
      return;
    }
    if (!el.matches('details[data-diff]')) return;
    const id = Number(el.dataset.diff);
    if (!el.open) { openDiffs.delete(id); return; }
    openDiffs.add(id);
    if (el.dataset.loaded) return;
    el.dataset.loaded = 'true';
    el.dataset.theme = api.context.theme;
    const gate = state?.current?.gates.find((g) => g.id === id);
    const commentable = !!gate && gate.kind === 'merge' && gate.status === 'pending'
      && !!state?.current && !controlsLocked(state.current.run);
    void mountDiff(el, api.rpc.bind(api), id, {
      dark: api.context.theme === 'dark',
      snapshotFiles: gate?.snapshot?.files,
      verification: gate?.snapshot?.verification,
      commentable,
      comments: inlineCommentsByGate.get(id) ?? [],
      onCommentsChange: (next) => {
        if (next.length) inlineCommentsByGate.set(id, next);
        else inlineCommentsByGate.delete(id);
        const btn = root.querySelector<HTMLButtonElement>(`[data-comment-btn="${id}"]`);
        if (btn) {
          btn.hidden = next.length === 0;
          btn.textContent = `Request changes (${next.length} comment${next.length === 1 ? '' : 's'})`;
        }
      },
    }).then((ok) => { if (!ok) delete el.dataset.loaded; });
  };
  root.addEventListener('toggle', onToggle, true);

  const onResize = () => render();
  window.addEventListener('resize', onResize);
  const unsub = api.onContextChange(() => {
    applyTheme(); selectedRun = null; allRuns = false; selected = null; firstPaint = true; notificationDeduper.reset(); void refresh(true);
  });
  const poll = () => {
    if (document.visibilityState === 'hidden') {
      const now = Date.now();
      if (now - lastHiddenPoll < HIDDEN_POLL_MS) return;
      lastHiddenPoll = now;
    }
    void refresh();
  };
  const onVisibility = () => { if (document.visibilityState !== 'hidden') void refresh(); };
  document.addEventListener('visibilitychange', onVisibility);
  const timer = window.setInterval(poll, POLL_MS);
  void refresh(true);

  teardown = () => {
    window.clearInterval(timer);
    window.removeEventListener('resize', onResize);
    unsub();
    root.removeEventListener('click', onClick);
    root.removeEventListener('change', onFilter);
    root.removeEventListener('input', onFilter);
    root.removeEventListener('toggle', onToggle, true);
    document.removeEventListener('visibilitychange', onVisibility);
    container.innerHTML = '';
  };
}

export function unmount() {
  teardown?.();
  teardown = null;
}

/** CloudCLI plugin tool-renderer slot: draws coagent tool calls in chat (manifest `toolRenderers`). */
export { renderTool } from './toolCards.js';
/** CloudCLI composer completion slot: `#agent` / `#agent:model` at the start of a message (manifest `inputCompletions`). */
export { getInputCompletions } from './completions.js';
export type { PluginCompletionContext, PluginCompletionHostApi, PluginCompletionItem, PluginProviderInfo } from './completions.js';

const SEEN_NOTICES_KEY = 'coagent.writableNotice.seen';
function loadSeenNotices(): string[] {
  try {
    const parsed = JSON.parse(safeStorage()?.getItem(SEEN_NOTICES_KEY) ?? '[]') as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
}
function saveSeenNotices(ids: string[]) {
  try { safeStorage()?.setItem(SEEN_NOTICES_KEY, JSON.stringify(ids.slice(-200))); } catch { /* blocked storage */ }
}

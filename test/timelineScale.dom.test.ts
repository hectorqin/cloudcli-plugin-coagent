// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, unmount } from '../src/frontend/index.js';
import type { AgentDTO, RunDetailDTO, StateDTO } from '../src/shared/protocol.js';

const usage = (totalMs: number | null = null) => ({ turns: totalMs === null ? 0 : 1, totalMs, currentTurnMs: null,
  lastContextTokens: null, contextWindow: null, inputTokens: null, outputTokens: null });
const agent = (id: string, status: AgentDTO['status'], role = 'coder', provider: AgentDTO['provider'] = 'claude'): AgentDTO => ({
  id, runId: 'r', role, provider, providerSessionId: null, appSessionId: null, cwd: '/repo', branch: null,
  worktreePath: null, status, task: null, result: null, lastError: null, busy: status === 'running', activity: [], usage: usage(65_000),
});
const detail = (): RunDetailDTO => ({
  run: { id: 'r', leadAgentId: 'lead', projectPath: '/repo', status: 'active', planStatus: 'approved', createdAt: '',
    usage: { turns: 0, totalMs: null, inputTokens: null, outputTokens: null } },
  agents: [agent('lead', 'lead', 'lead'), agent('active-coder', 'running', 'coder', 'codex'),
    agent('finished-coder', 'merged', 'coder', 'codex'), agent('reader-done', 'ended', 'reviewer', 'claude')],
  messages: [{ id: 1, runId: 'r', from: 'reader-done', to: 'lead', kind: 'message', body: 'filtered secret', createdAt: '',
    deliveredAt: '', state: 'delivered', attempts: 1 }], events: [], gates: [],
});
const state = (current = detail(), revision = '1.1.0.0.x'): StateDTO => ({
  setup: { apiKeyConfigured: true, registration: {}, autoRegister: true }, me: 'lead', current, runs: [], revision,
});
const api = (rpc: (method: string, path: string) => Promise<unknown>) => ({
  context: { theme: 'light' as const, project: null, session: { id: 'lead-app', title: '' } },
  onContextChange: () => () => {}, rpc,
});

afterEach(() => { unmount(); document.body.innerHTML = ''; localStorage.clear(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('large timeline controls', () => {
  it('renders a session run switcher, switches through open-run, and always exposes All runs', async () => {
    const current = detail();
    current.run.id = 'r-new';
    current.agents = current.agents.map((a) => ({ ...a, runId: 'r-new' }));
    const old = detail();
    old.run = { ...old.run, id: 'r-old', status: 'ended', archived: true };
    old.agents = old.agents.map((a) => ({ ...a, runId: 'r-old' }));
    const sessionRuns = [
      { id: 'r-new', status: 'active' as const, archived: false, createdAt: '2026-02-02', parentRunId: null, planStatus: 'approved' as const, phase: 2 },
      { id: 'r-old', status: 'ended' as const, archived: true, createdAt: '2026-01-01', parentRunId: null, planStatus: 'approved' as const, phase: 1 },
    ];
    const list = { ...state(current), current: null, runs: [{ ...current.run, agentCount: 1, pendingGates: 0 }] };
    const paths: string[] = [];
    const container = document.createElement('div'); document.body.append(container);
    mount(container, api(async (_method, path) => {
      paths.push(path);
      const query = new URLSearchParams(path.split('?')[1]);
      if (query.get('run') === 'r-old') return { ...state(old), sessionRuns };
      if (!query.has('session') && !query.has('run')) return list;
      return { ...state(current), sessionRuns };
    }));
    await vi.waitFor(() => expect(container.querySelector('[data-act="open-run"][data-id="r-old"]')).not.toBeNull());
    expect(container.querySelector('[data-run-switch="segments"]')).not.toBeNull();
    expect(container.querySelector('[data-id="r-old"]')?.getAttribute('title')).toBe('Phase 1 · ended · archived');
    expect(container.querySelector('[data-act="back"]')).not.toBeNull();
    container.querySelector<HTMLButtonElement>('[data-act="open-run"][data-id="r-old"]')!.click();
    await vi.waitFor(() => expect(container.querySelector('.run-identity b')?.textContent).toBe('r-old'));
    container.querySelector<HTMLButtonElement>('[data-act="back"]')!.click();
    await vi.waitFor(() => expect(container.textContent).toContain('Runs by phase chain'));
    expect(paths.some((path) => path === 'state?')).toBe(true);
  });

  it('keeps working with an old broker that omits sessionRuns', async () => {
    const container = document.createElement('div'); document.body.append(container);
    mount(container, api(async () => state()));
    await vi.waitFor(() => expect(container.querySelector('.run-identity b')?.textContent).toBe('r'));
    expect(container.querySelector('[data-act="back"]')?.textContent).toBe('All runs');
    expect(container.textContent).not.toContain('Session runs:');
  });

  it('refreshes a manually selected run when its session run list changes', async () => {
    vi.useFakeTimers();
    const newest = detail(); newest.run.id = 'r-new';
    const selected = detail(); selected.run = { ...selected.run, id: 'r-old', status: 'ended' };
    const initialRuns = [
      { id: 'r-new', status: 'active' as const, archived: false, createdAt: '2', parentRunId: null, planStatus: 'approved' as const, phase: 1 },
      { id: 'r-old', status: 'ended' as const, archived: false, createdAt: '1', parentRunId: null, planStatus: 'approved' as const, phase: 1 },
    ];
    const changedRuns = [
      { id: 'r-child', status: 'active' as const, archived: false, createdAt: '3', parentRunId: 'r-new', planStatus: 'pending' as const, phase: 2 },
      initialRuns[0], { ...initialRuns[1], archived: true },
    ];
    let selectedFetches = 0;
    const paths: string[] = [];
    const container = document.createElement('div'); document.body.append(container);
    mount(container, api(async (_method, path) => {
      paths.push(path);
      if (path.startsWith('state/version')) return { runId: 'r-old', revision: 'same', sessionRuns: changedRuns };
      if (new URLSearchParams(path.split('?')[1]).get('run') === 'r-old') {
        selectedFetches++;
        return { ...state(selected, 'same'), sessionRuns: selectedFetches > 1 ? changedRuns : initialRuns };
      }
      return { ...state(newest, 'same'), sessionRuns: initialRuns };
    }));
    await vi.advanceTimersByTimeAsync(0);
    container.querySelector<HTMLButtonElement>('[data-act="open-run"][data-id="r-old"]')!.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(selectedFetches).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(paths.find((path) => path.startsWith('state/version'))).toContain('session=lead-app');
    expect(paths.find((path) => path.startsWith('state/version'))).toContain('run=r-old');
    expect(selectedFetches).toBe(2);
    expect(container.querySelector('[data-run-switch="segments"] [data-id="r-child"]')).not.toBeNull();
    expect(container.querySelector('[data-run-switch="segments"] [data-id="r-old"]')).not.toBeNull();
  });

  it('keeps registration details in Settings and uses a select for four or more session runs', async () => {
    const current = detail();
    const sessionRuns = ['r', 'r-2', 'r-3', 'r-4'].map((id, index) => ({
      id, status: 'active' as const, archived: false, createdAt: String(index), parentRunId: null,
      planStatus: 'approved' as const, phase: index + 1,
    }));
    const registered = { ...state(current), sessionRuns, setup: { apiKeyConfigured: true, autoRegister: true,
      registration: { claude: 'registered', codex: 'registered', 'claude-skill': 'registered', 'codex-skill': 'registered' } } };
    const switched = detail(); switched.run = { ...switched.run, id: 'r-2' };
    const container = document.createElement('div'); document.body.append(container);
    mount(container, api(async (_method, path) => path.includes('run=r-2') ? { ...registered, current: switched } : registered));
    await vi.waitFor(() => expect(container.querySelector('[data-run-switch="select"] select')).not.toBeNull());
    const settings = container.querySelector('.settings-menu')!;
    expect(settings.textContent).toContain('claude registered');
    expect(container.querySelector('.global-title')?.textContent).toContain('MCP ✓ · skills ✓');
    expect(container.querySelector('[data-run-switch="segments"]')).toBeNull();
    const select = container.querySelector<HTMLSelectElement>('[data-run-switch="select"] select')!;
    select.focus(); select.value = 'r-2'; select.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(container.querySelector('.run-identity b')?.textContent).toBe('r-2'));
  });

  it('keeps Settings open when polling renders a changed state', async () => {
    vi.useFakeTimers();
    const before = state(detail(), 'before');
    const after = state(detail(), 'after');
    after.current!.run.usage = { turns: 1, totalMs: 1000, inputTokens: 2, outputTokens: 3 };
    let full = 0;
    const container = document.createElement('div'); document.body.append(container);
    mount(container, api(async (_method, path) => {
      if (path.startsWith('state/version')) return { runId: 'r', revision: 'after' };
      return full++ === 0 ? before : after;
    }));
    await vi.advanceTimersByTimeAsync(0);
    const settings = container.querySelector<HTMLDetailsElement>('[data-menu="settings"]')!;
    settings.open = true;
    settings.dispatchEvent(new Event('toggle'));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(full).toBe(2);
    expect(container.querySelector<HTMLDetailsElement>('[data-menu="settings"]')?.open).toBe(true);
  });

  it('does not show archive-all or a zero-result message when nothing is archivable', async () => {
    const ended = detail();
    ended.run.status = 'ended';
    const container = document.createElement('div'); document.body.append(container);
    mount(container, { ...api(async () => state(ended)), archiveProject: vi.fn(async () => ({ ok: true as const })) });
    await vi.waitFor(() => expect(container.querySelector('[data-act="download-report"]')).not.toBeNull());
    expect(container.querySelector('[data-act="archive-all"]')).toBeNull();
    expect(container.textContent).not.toContain('Archive all: 0 archived.');
  });

  it('keeps Cleanup open after deleting merged branches and resizing', async () => {
    const ended = detail();
    ended.run.status = 'ended';
    ended.agents[2] = { ...ended.agents[2], cwd: '/repo-worktrees/finished-coder', branch: 'coagent/finished-coder' };
    const rpc = vi.fn(async (method: string, path: string) => path.endsWith('/branches/delete-merged')
      ? { deleted: ['coagent/finished-coder'], skipped: [] } : state(ended));
    const container = document.createElement('div'); document.body.append(container);
    mount(container, api(rpc));
    await vi.waitFor(() => expect(container.querySelector('[data-act="delete-branches"]')).not.toBeNull());
    const cleanup = container.querySelector<HTMLDetailsElement>('[data-menu="cleanup"]')!;
    cleanup.open = true;
    cleanup.dispatchEvent(new Event('toggle'));

    container.querySelector<HTMLButtonElement>('[data-act="delete-branches"]')!.click();
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('POST', 'runs/r/branches/delete-merged', { agentId: 'lead' }));
    await vi.waitFor(() => expect(container.textContent).toContain('deleted 1'));
    expect(container.querySelector<HTMLDetailsElement>('[data-menu="cleanup"]')?.open).toBe(true);

    window.dispatchEvent(new Event('resize'));
    expect(container.querySelector<HTMLDetailsElement>('[data-menu="cleanup"]')?.open).toBe(true);
  });

  it('forgets an open Cleanup menu after it disappears', async () => {
    vi.useFakeTimers();
    const withCleanup = detail();
    withCleanup.run.status = 'ended';
    withCleanup.agents[2] = { ...withCleanup.agents[2], cwd: '/repo-worktrees/finished-coder', branch: 'coagent/finished-coder' };
    const withoutCleanup = detail();
    withoutCleanup.run.status = 'ended';
    const revisions = ['without-cleanup', 'with-cleanup'];
    const details = [state(withCleanup, 'initial'), state(withoutCleanup, revisions[0]), state(withCleanup, revisions[1])];
    let full = 0, version = 0;
    const container = document.createElement('div'); document.body.append(container);
    mount(container, api(async (_method, path) => path.startsWith('state/version')
      ? { runId: 'r', revision: revisions[version++] } : details[full++]));
    await vi.advanceTimersByTimeAsync(0);
    const cleanup = container.querySelector<HTMLDetailsElement>('[data-menu="cleanup"]')!;
    cleanup.open = true;
    cleanup.dispatchEvent(new Event('toggle'));

    await vi.advanceTimersByTimeAsync(2_000);
    expect(container.querySelector('[data-menu="cleanup"]')).toBeNull();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(container.querySelector<HTMLDetailsElement>('[data-menu="cleanup"]')?.open).toBe(false);
  });

  it('folds finished lanes, expands on click, and restores the per-run choice', async () => {
    const container = document.createElement('div'); document.body.append(container);
    mount(container, api(async () => state()));
    await vi.waitFor(() => expect(container.querySelector('[data-act="lane-expand"][data-id="finished-coder"]')).not.toBeNull());
    expect(container.querySelector('.lane-h[data-id="active-coder"]')).not.toBeNull();
    expect(container.textContent).toContain('coder · codex · merged · 1m 5s');
    container.querySelector<HTMLButtonElement>('[data-act="lane-expand"][data-id="finished-coder"]')!.click();
    expect(container.querySelector('.lane-h[data-id="finished-coder"]')).not.toBeNull();
    expect(container.querySelector('[data-act="lane-expand"][data-id="finished-coder"]')).toBeNull();
    unmount();

    mount(container, api(async () => state()));
    await vi.waitFor(() => expect(container.querySelector('.lane-h[data-id="finished-coder"]')).not.toBeNull());
    container.querySelector<HTMLButtonElement>('[data-act="lane-collapse"][data-id="finished-coder"]')!.click();
    expect(container.querySelector('[data-act="lane-expand"][data-id="finished-coder"]')).not.toBeNull();
  });

  it('applies active, provider, role, and agent-id filters to lanes and rows', async () => {
    const container = document.createElement('div'); document.body.append(container);
    mount(container, api(async () => state()));
    await vi.waitFor(() => expect(container.querySelector('[data-toolbar]')).not.toBeNull());
    container.querySelector<HTMLButtonElement>('[data-act="active-filter"]')!.click();
    expect(container.querySelector('[data-id="reader-done"]')).toBeNull();
    expect(container.querySelector('svg')!.textContent).not.toContain('filtered secret');
    container.querySelector<HTMLButtonElement>('[data-act="active-filter"]')!.click();

    const provider = container.querySelector<HTMLSelectElement>('[data-filter="provider"]')!;
    provider.value = 'claude'; provider.dispatchEvent(new Event('change', { bubbles: true }));
    expect(container.querySelector('[data-id="active-coder"]')).toBeNull();
    const role = container.querySelector<HTMLSelectElement>('[data-filter="role"]')!;
    role.value = 'reviewer'; role.dispatchEvent(new Event('change', { bubbles: true }));
    expect(container.querySelector('[data-id="finished-coder"]')).toBeNull();
    const text = container.querySelector<HTMLInputElement>('[data-filter="text"]')!;
    text.value = 'reader'; text.dispatchEvent(new Event('input', { bubbles: true }));
    expect(container.querySelector('[data-id="reader-done"]')).not.toBeNull();
  });

  it('checks the revision and skips a full state fetch when it is unchanged', async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const container = document.createElement('div'); document.body.append(container);
    mount(container, api(async (_method, path) => {
      calls.push(path);
      return path.startsWith('state/version') ? { runId: 'r', revision: '1.1.0.0.x' } : state();
    }));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls.filter((p) => /^state\?/.test(p))).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls.filter((p) => p.startsWith('state/version'))).toHaveLength(1);
    expect(calls.filter((p) => /^state\?/.test(p))).toHaveLength(1);
  });

  it('backs network polling off while the document is hidden', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const calls: string[] = [];
    const container = document.createElement('div'); document.body.append(container);
    mount(container, api(async (_method, path) => { calls.push(path); return path.startsWith('state/version')
      ? { runId: 'r', revision: '1.1.0.0.x' } : state(); }));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls.filter((p) => p.startsWith('state/version'))).toHaveLength(1);
  });

  it('falls through when the session resolves to a newer run', async () => {
    vi.useFakeTimers();
    const old = state(detail(), 'old-revision');
    const nextDetail = detail();
    nextDetail.run = { ...nextDetail.run, id: 'r-new' };
    const next = state(nextDetail, 'new-revision');
    let full = 0;
    const container = document.createElement('div'); document.body.append(container);
    mount(container, api(async (_method, path) => {
      if (path.startsWith('state/version')) return { runId: 'r-new', revision: 'new-revision' };
      return full++ === 0 ? old : next;
    }));
    await vi.advanceTimersByTimeAsync(0);
    expect(container.querySelector('.run-identity b')?.textContent).toBe('r');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(container.querySelector('.run-identity b')?.textContent).toBe('r-new');
    expect(full).toBe(2);
  });

  it('drops the previous run cursors when the session switches runs', async () => {
    vi.useFakeTimers();
    const old = state(detail(), 'old-revision');
    old.current!.messages[0].id = 900;
    old.current!.events = [{ id: 800, runId: 'r', agentId: 'lead', type: 'turn_start', data: {}, createdAt: '' }];
    const nextDetail = detail();
    nextDetail.run = { ...nextDetail.run, id: 'r-new' };
    const next = state(nextDetail, 'new-revision');
    const fullPaths: string[] = [];
    let full = 0;
    const container = document.createElement('div'); document.body.append(container);
    mount(container, api(async (_method, path) => {
      if (path.startsWith('state/version')) return { runId: 'r-new', revision: 'new-revision' };
      fullPaths.push(path);
      return full++ === 0 ? old : next;
    }));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fullPaths).toHaveLength(2);
    expect(fullPaths[1]).not.toContain('after_message');
    expect(fullPaths[1]).not.toContain('after_event');
    expect(container.querySelector('.run-identity b')?.textContent).toBe('r-new');
  });

  it('does not carry timeline cursors through open-run or back navigation', async () => {
    const d = detail();
    const list: StateDTO = {
      ...state(), current: null,
      runs: [{ ...d.run, agentCount: d.agents.length, pendingGates: 0 }],
    };
    const paths: string[] = [];
    const container = document.createElement('div'); document.body.append(container);
    mount(container, api(async (_method, path) => {
      paths.push(path);
      return new URLSearchParams(path.split('?')[1]).has('run') ? state(d) : list;
    }));
    await vi.waitFor(() => expect(container.querySelector('[data-act="open-run"]')).not.toBeNull());
    container.querySelector<HTMLButtonElement>('[data-act="open-run"]')!.click();
    await vi.waitFor(() => expect(container.querySelector('[data-act="back"]')).not.toBeNull());
    container.querySelector<HTMLButtonElement>('[data-act="back"]')!.click();
    await vi.waitFor(() => expect(container.querySelector('[data-act="open-run"]')).not.toBeNull());
    container.querySelector<HTMLButtonElement>('[data-act="open-run"]')!.click();
    await vi.waitFor(() => expect(paths.filter((path) => path.startsWith('state?'))).toHaveLength(4));
    for (const path of paths.filter((item) => item.startsWith('state?'))) {
      expect(path).not.toContain('after_message');
      expect(path).not.toContain('after_event');
    }
  });

  it('replaces a reopened run cache so older paging starts at the newest page without a gap', async () => {
    const d = detail();
    const list: StateDTO = {
      ...state(), current: null,
      runs: [{ ...d.run, agentCount: d.agents.length, pendingGates: 0 }],
    };
    const page = (from: number, label: string, beforeMessage: number | null) => {
      const current = detail();
      current.messages = Array.from({ length: 200 }, (_, i) => ({
        id: from + i, runId: 'r', from: 'lead', to: 'active-coder', kind: 'message' as const,
        body: `${label}-${from + i}`, createdAt: new Date(1_800_000_000_000 + from + i).toISOString(),
        deliveredAt: '', state: 'delivered' as const, attempts: 1,
      }));
      return { ...state(current), history: { beforeMessage, beforeEvent: null } };
    };
    const old = page(1, 'old', 1);
    const newest = page(401, 'new', 401);
    const older = page(201, 'middle', 201);
    let opens = 0;
    const paths: string[] = [];
    const container = document.createElement('div'); document.body.append(container);
    mount(container, api(async (_method, path) => {
      paths.push(path);
      const query = new URLSearchParams(path.split('?')[1]);
      if (query.has('before_message')) return older;
      if (query.has('run')) return opens++ === 0 ? old : newest;
      return list;
    }));
    await vi.waitFor(() => expect(container.querySelector('[data-act="open-run"]')).not.toBeNull());
    container.querySelector<HTMLButtonElement>('[data-act="open-run"]')!.click();
    await vi.waitFor(() => expect(container.textContent).toContain('old-1'));
    container.querySelector<HTMLButtonElement>('[data-act="back"]')!.click();
    await vi.waitFor(() => expect(container.querySelector('[data-act="open-run"]')).not.toBeNull());
    container.querySelector<HTMLButtonElement>('[data-act="open-run"]')!.click();
    await vi.waitFor(() => expect(container.textContent).toContain('new-401'));
    expect(container.textContent).not.toContain('old-1');
    container.querySelector<HTMLButtonElement>('[data-act="load-older"]')!.click();
    await vi.waitFor(() => expect(paths.some((path) => path.includes('before_message=401'))).toBe(true));
    expect(paths.some((path) => path.includes('before_message=1'))).toBe(false);
  });

  it('preserves focused end options and filter text across background state changes', async () => {
    vi.useFakeTimers();
    let revision = 'one';
    const current = detail();
    current.agents[1].worktreePath = '/repo-wt';
    const container = document.createElement('div'); document.body.append(container);
    mount(container, api(async (_method, path) => path.startsWith('state/version')
      ? { runId: 'r', revision } : state(current, revision)));
    await vi.advanceTimersByTimeAsync(0);
    container.querySelector<HTMLButtonElement>('[data-act="end"]')!.click();
    const option = container.querySelector<HTMLInputElement>('[data-end-option="worktrees"]')!;
    option.click(); option.focus();
    revision = 'two';
    await vi.advanceTimersByTimeAsync(2_000);
    expect(container.querySelector('[data-end-option="worktrees"]')).toBe(option);
    expect(option.checked).toBe(true);

    option.blur();
    const filter = container.querySelector<HTMLInputElement>('[data-filter="text"]')!;
    filter.value = 'active'; filter.dispatchEvent(new Event('input', { bubbles: true }));
    const focused = container.querySelector<HTMLInputElement>('[data-filter="text"]')!;
    expect(document.activeElement).toBe(focused);
    revision = 'three';
    await vi.advanceTimersByTimeAsync(2_000);
    expect(container.querySelector('[data-filter="text"]')).toBe(focused);
    expect(focused.value).toBe('active');
  });

  it('clears a stale error when the following revision is unchanged', async () => {
    vi.useFakeTimers();
    let versionCalls = 0, fullCalls = 0;
    const container = document.createElement('div'); document.body.append(container);
    mount(container, api(async (_method, path) => {
      if (path.startsWith('state/version')) return { runId: 'r', revision: ++versionCalls === 1 ? 'changed' : 'one' };
      if (++fullCalls === 2) throw new Error('broker restarted');
      return state(detail(), 'one');
    }));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(container.textContent).toContain('broker restarted');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(container.textContent).not.toContain('broker restarted');
  });

  it('re-enables revision checks after a transient endpoint failure', async () => {
    vi.useFakeTimers();
    let transient = true, versions = 0, fulls = 0;
    const container = document.createElement('div'); document.body.append(container);
    mount(container, api(async (_method, path) => {
      if (path.startsWith('state/version')) {
        versions++;
        if (transient) { transient = false; throw new Error('temporary'); }
        return { runId: 'r', revision: 'one' };
      }
      fulls++;
      return state(detail(), 'one');
    }));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(versions).toBe(2);
    expect(fulls).toBe(2);
  });

  it('keeps a 60-agent, 2k-event fixture compact and renders within the DOM budget', async () => {
    const d = detail();
    d.agents = [agent('lead', 'lead', 'lead'), agent('active-coder', 'running', 'coder', 'codex')];
    for (let i = 0; i < 58; i++) d.agents.push(agent(`done-${i}`, i % 2 ? 'ended' : 'merged', i % 3 ? 'coder' : 'reviewer'));
    d.events = Array.from({ length: 2_000 }, (_, i) => ({ id: i + 1, runId: 'r', agentId: `done-${i % 58}`,
      type: 'turn_start' as const, data: {}, createdAt: new Date(1_800_000_000_000 + i).toISOString() }));
    d.events[0] = { ...d.events[0], agentId: 'active-coder', type: 'spawned', data: { provider: '<codex>' } };
    d.messages = [];
    const container = document.createElement('div'); document.body.append(container);
    const start = performance.now();
    mount(container, api(async () => state(d, '2000.0.0.0.x')));
    await vi.waitFor(() => expect(container.querySelectorAll('.folded-lane')).toHaveLength(58));
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(1_500);
    expect(container.querySelectorAll('svg .hit').length).toBeLessThan(20);
    expect(container.querySelector('codex')).toBeNull();
  });
});

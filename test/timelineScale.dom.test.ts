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
      return path.startsWith('state/version') ? { revision: '1.1.0.0.x' } : state();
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
      ? { revision: '1.1.0.0.x' } : state(); }));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls.filter((p) => p.startsWith('state/version'))).toHaveLength(1);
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

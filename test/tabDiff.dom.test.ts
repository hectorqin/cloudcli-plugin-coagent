// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentDTO, GateDTO, StateDTO } from '../src/shared/protocol.js';

const renders = vi.hoisted(() => ({ count: 0 }));
vi.mock('../src/frontend/diffView.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/frontend/diffView.js')>();
  return { ...real, mountDiff: (...args: Parameters<typeof real.mountDiff>) => { renders.count++; return real.mountDiff(...args); } };
});
const { mount, unmount, renderTool } = await import('../src/frontend/index.js');

const usage = { turns: 0, totalMs: null, currentTurnMs: null, lastContextTokens: null, contextWindow: null, inputTokens: null, outputTokens: null };
const agent = (id: string, role: string, status: AgentDTO['status']): AgentDTO => ({
  id, runId: 'r', role, provider: 'claude', providerSessionId: null, appSessionId: null, cwd: '/x', branch: null,
  worktreePath: null, status, task: null, result: null, lastError: null, busy: false, activity: [], usage,
});
const gate: GateDTO = {
  id: 8, runId: 'r', kind: 'merge', requestedBy: 'lead', subjectAgent: 'coder-1', payload: 'ready', status: 'pending', comment: null, createdAt: '',
  snapshot: { workerHead: 'abc', leadHead: 'def', mergeBase: 'aaa', diffTruncated: false,
    files: [{ path: 'a.ts', oldPath: null, status: 'M', additions: 1, deletions: 1, binary: false }] },
};
const stateWith = (workerStatus: AgentDTO['status']): StateDTO => ({
  setup: { apiKeyConfigured: true, registration: {}, autoRegister: true }, me: 'lead', runs: [],
  current: {
    run: { id: 'r', leadAgentId: 'lead', projectPath: '/x', status: 'active', planStatus: 'approved', createdAt: '', usage: { turns: 0, totalMs: null, inputTokens: null, outputTokens: null } },
    agents: [agent('lead', 'lead', 'lead'), agent('coder-1', 'coder', workerStatus)], messages: [], events: [], gates: [gate],
  },
});
const DIFF = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n';

afterEach(() => { unmount(); vi.useRealTimers(); vi.unstubAllGlobals(); document.body.innerHTML = ''; localStorage.clear(); });

describe('tab gate drawer', () => {
  it('shows the Antigravity warning and persists provider participation toggles', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const state = stateWith('idle');
    state.setup.providersEnabled = { claude: true, codex: true, antigravity: true };
    state.current!.run.warnedProviders = ['antigravity'];
    state.current!.events = []; // the warning may already be outside the paged event window
    const rpc = vi.fn(async () => state);
    const container = document.createElement('div');
    document.body.append(container);
    mount(container, { context: { theme: 'dark', project: null, session: { id: 's', title: '' } }, onContextChange: () => () => {}, rpc });
    await vi.waitFor(() => expect(container.textContent).toContain('Antigravity risk'));
    const toggle = container.querySelector<HTMLInputElement>('[data-act="provider-toggle"][data-provider="antigravity"]')!;
    toggle.click();
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('PUT', 'config', { providersEnabled: { antigravity: false } }));
  });

  it('keeps an opened diff mounted across state redraws (no re-render for the same gate and theme)', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let state = stateWith('reported');
    const rpc = vi.fn(async (_m: string, path: string) => (path.startsWith('gates/8/diff') ? { diff: DIFF, truncated: false } : state));
    const container = document.createElement('div');
    document.body.append(container);
    mount(container, { context: { theme: 'dark', project: null, session: { id: 's', title: '' } }, onContextChange: () => () => {}, rpc });
    await vi.waitFor(() => expect(container.querySelector('[data-type="gate"][data-id="8"]')).not.toBeNull());

    container.querySelector<HTMLElement>('button[data-type="gate"][data-id="8"]')!.click();
    const details = container.querySelector<HTMLDetailsElement>('details[data-diff="8"]')!;
    details.open = true;
    details.dispatchEvent(new Event('toggle'));
    await vi.waitFor(() => expect(container.querySelector('.d2h-file-wrapper')).not.toBeNull());
    expect(renders.count).toBe(1);
    const host = container.querySelector('.cad-host')!;
    // The user collapses the file.
    host.querySelector<HTMLInputElement>('.d2h-file-collapse-input')!.click();

    state = stateWith('merged'); // a state change: the tab redraws on the next poll
    vi.advanceTimersByTime(2000);
    await vi.waitFor(() => expect(container.querySelector('details[data-diff="8"]')).not.toBe(details));

    const again = container.querySelector<HTMLDetailsElement>('details[data-diff="8"]')!;
    expect(again.open).toBe(true);
    expect(again.querySelector('.cad-host')).toBe(host); // same DOM node, moved over
    expect(host.querySelector('.d2h-file-diff')!.classList.contains('d2h-d-none')).toBe(true);
    expect(renders.count).toBe(1);
    expect(rpc.mock.calls.filter(([, p]) => p.startsWith('gates/')).length).toBe(1);
  });
});

const adhocState = (): StateDTO => {
  const st = stateWith('reported');
  const d = st.current!;
  d.run.kind = 'adhoc';
  d.run.canManage = true;
  d.agents[1] = { ...d.agents[1], writable: true, unmergedWarning: true, replyToAgentId: 'lead', appSessionId: 'app-coder-1', branch: 'coagent/r/coder-1' };
  d.agents.push({ ...agent('helper-1', 'helper', 'running'), busy: true, replyToAgentId: 'lead', resultDeliveryPolicy: 'none' });
  d.gates = [{ ...gate, unreviewed: true, leadDirty: true, reviewProvider: 'codex' }];
  return st;
};
const mountTab = (rpc: (m: string, p: string, b?: unknown) => Promise<unknown>) => {
  const container = document.createElement('div');
  document.body.append(container);
  const spy = vi.fn(rpc);
  mount(container, { context: { theme: 'light', project: null, session: { id: 's', title: '' } }, onContextChange: () => () => {}, rpc: spy });
  return { container, rpc: spy };
};

describe('adhoc delegation tab', () => {
  it('opens adhoc runs on the session tree with a 委派 badge and can switch to the timeline and back', async () => {
    const st = adhocState();
    const { container } = mountTab(async () => st);
    await vi.waitFor(() => expect(container.querySelector('[data-session-tree]')).not.toBeNull());
    expect(container.querySelector('[data-kind="adhoc"]')?.textContent).toBe('委派');
    expect(container.textContent).not.toContain('Templates (');
    expect(container.querySelector('[data-tree-node="coder-1"]')?.textContent).toContain('claude·coder-1');
    expect(container.querySelector('[data-tree-node="helper-1"]')?.textContent).toContain('静默未送达');
    container.querySelector<HTMLButtonElement>('[data-act="view-mode"][data-mode="timeline"]')!.click();
    expect(container.querySelector('[data-session-tree]')).toBeNull();
    expect(container.querySelector('.lanes')).not.toBeNull();
    container.querySelector<HTMLButtonElement>('[data-act="view-mode"][data-mode="tree"]')!.click();
    expect(container.querySelector('[data-session-tree]')).not.toBeNull();
    // Folding the lead hides its children.
    container.querySelector<HTMLButtonElement>('[data-act="tree-toggle"][data-id="lead"]')!.click();
    expect(container.querySelector('[data-tree-node="coder-1"]')).toBeNull();
  });

  it('keeps planned runs on the timeline by default with a switch to the tree', async () => {
    const st = stateWith('reported');
    const { container } = mountTab(async () => st);
    await vi.waitFor(() => expect(container.querySelector('.lanes')).not.toBeNull());
    expect(container.querySelector('[data-session-tree]')).toBeNull();
    container.querySelector<HTMLButtonElement>('[data-act="view-mode"][data-mode="tree"]')!.click();
    expect(container.querySelector('[data-session-tree]')).not.toBeNull();
  });

  it('shows the one-time writable helper notice and remembers its dismissal', async () => {
    const st = adhocState();
    const { container } = mountTab(async () => st);
    await vi.waitFor(() => expect(container.querySelector('[data-writable-notice]')).not.toBeNull());
    expect(container.querySelector('[data-writable-notice]')!.textContent).toContain('独立 worktree');
    expect(container.querySelector('[data-writable-notice]')!.textContent).toContain('人工审批');
    container.querySelector<HTMLButtonElement>('[data-act="dismiss-writable-notice"]')!.click();
    expect(container.querySelector('[data-writable-notice]')).toBeNull();
    unmount();
    const again = mountTab(async () => st).container;
    await vi.waitFor(() => expect(again.querySelector('[data-session-tree]')).not.toBeNull());
    expect(again.querySelector('[data-writable-notice]')).toBeNull();
  });

  it('tree node actions: stop receiving results and abandon an unmerged writer keep the worktree', async () => {
    vi.stubGlobal('confirm', () => true);
    const st = adhocState();
    st.current!.agents[2] = { ...st.current!.agents[2], busy: false, status: 'idle' };
    st.current!.agents.push({ ...agent('helper-2', 'helper', 'running'), busy: true, replyToAgentId: 'lead' });
    const { container, rpc } = mountTab(async () => st);
    await vi.waitFor(() => expect(container.querySelector('[data-act="tree-end"][data-id="helper-1"]')).not.toBeNull());
    // Mid-turn helpers cannot be ended (the broker refuses): their button is disabled and carries no id.
    const busy = container.querySelector('[data-tree-node="helper-2"] [data-act="tree-end"]') as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    busy.click();
    expect(rpc.mock.calls.some(([m, p]) => m === 'POST' && String(p).includes('/end'))).toBe(false);
    container.querySelector<HTMLButtonElement>('[data-act="tree-end"][data-id="helper-1"]')!.click();
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('POST', 'agents/helper-1/end', { removeWorktree: false }));
    expect(container.querySelector('[data-unmerged="coder-1"]')?.textContent).toContain('待合并或放弃');
    container.querySelector<HTMLButtonElement>('[data-act="tree-abandon"][data-id="coder-1"]')!.click();
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('POST', 'agents/coder-1/end', { removeWorktree: false }));
  });

  it('clicking a tree node opens its drawer with the full result loader and the merge diff', async () => {
    const st = adhocState();
    st.current!.agents[1].result = 'summary';
    const { container } = mountTab(async () => st);
    await vi.waitFor(() => expect(container.querySelector('[data-session-tree]')).not.toBeNull());
    container.querySelector<HTMLElement>('.tree-main[data-id="coder-1"]')!.click();
    const drawer = container.querySelector('.drawer')!;
    expect(drawer.querySelector('[data-act="load-result"][data-id="coder-1"]')).not.toBeNull();
    expect(drawer.querySelector('details[data-diff="8"]')).not.toBeNull();
    expect(drawer.textContent).toContain('未经 agent 审查');
  });

  it('unreviewed merge gate: banner, dirty lead warning, auto-opened diff, merge now and review-first buttons', async () => {
    const st = adhocState();
    const { container, rpc } = mountTab(async (_m, path) => (path.startsWith('gates/8/diff') ? { diff: DIFF, truncated: false } : st));
    await vi.waitFor(() => expect(container.querySelector('.pending')?.textContent).toContain('未经 agent 审查'));
    container.querySelector<HTMLElement>('button[data-type="gate"][data-id="8"]')!.click();
    const drawer = container.querySelector('.drawer')!;
    expect(drawer.querySelector('[data-unreviewed-gate="8"]')?.textContent).toContain('未经 agent 审查');
    expect(drawer.querySelector('[data-lead-dirty]')?.textContent).toContain('未提交改动');
    expect(drawer.querySelector<HTMLDetailsElement>('details[data-diff="8"]')!.open).toBe(true);
    await vi.waitFor(() => expect(container.querySelector('.d2h-file-wrapper')).not.toBeNull());
    expect(drawer.querySelector('[data-act="approve"]')?.textContent).toBe('直接合并');
    container.querySelector<HTMLButtonElement>('[data-act="gate-review"]')!.click();
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('POST', 'gates/8/review', {}));
    container.querySelector<HTMLElement>('button[data-type="gate"][data-id="8"]')!.click();
    container.querySelector<HTMLButtonElement>('[data-act="approve"][data-id="8"]')!.click();
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('POST', 'gates/8', { approve: true, comment: '' }));
    expect(container.querySelector('[data-act="reject"][data-id="8"]')).not.toBeNull();
  });

  it('disables review-first when no review provider is available', async () => {
    const st = adhocState();
    st.current!.gates[0].reviewProvider = null;
    st.current!.gates[0].leadDirty = false;
    const { container } = mountTab(async () => st);
    await vi.waitFor(() => expect(container.querySelector('button[data-type="gate"][data-id="8"]')).not.toBeNull());
    container.querySelector<HTMLElement>('button[data-type="gate"][data-id="8"]')!.click();
    expect(container.querySelector<HTMLButtonElement>('[data-act="gate-review"]')!.disabled).toBe(true);
    expect(container.querySelector('.drawer')!.textContent).toContain('无可用审查 provider');
    expect(container.querySelector('[data-lead-dirty]')).toBeNull();
  });

  it('saves the delegation settings through PUT /config', async () => {
    const st = adhocState();
    st.setup.adhocIdleMinutes = 90;
    st.setup.adhocBudgetTokens = null;
    st.setup.delegateDefaultProvider = null;
    const { container, rpc } = mountTab(async () => st);
    await vi.waitFor(() => expect(container.querySelector('[data-delegation-settings]')).not.toBeNull());
    const settings = container.querySelector('[data-delegation-settings]')!;
    expect(settings.textContent).toContain('Claude 不计入');
    const idle = settings.querySelector<HTMLInputElement>('[data-setting="adhocIdleMinutes"]')!;
    expect(idle.value).toBe('90');
    const budget = settings.querySelector<HTMLInputElement>('[data-setting="adhocBudgetTokens"]')!;
    expect(budget.value).toBe('');
    expect(budget.placeholder).toBe('不限');
    const select = settings.querySelector<HTMLSelectElement>('[data-setting="delegateDefaultProvider"]')!;
    expect([...select.options].map((o) => o.value)).toEqual(['', 'claude', 'codex', 'antigravity']);
    expect(select.options[0].textContent).toContain('自动');
    idle.value = '30';
    idle.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('PUT', 'config', { adhocIdleMinutes: 30 }));
    container.querySelector<HTMLInputElement>('[data-setting="adhocBudgetTokens"]')!.value = '50000';
    container.querySelector<HTMLInputElement>('[data-setting="adhocBudgetTokens"]')!.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('PUT', 'config', { adhocBudgetTokens: 50000 }));
    container.querySelector<HTMLInputElement>('[data-setting="adhocBudgetTokens"]')!.value = '';
    container.querySelector<HTMLInputElement>('[data-setting="adhocBudgetTokens"]')!.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('PUT', 'config', { adhocBudgetTokens: null }));
    const sel = container.querySelector<HTMLSelectElement>('[data-setting="delegateDefaultProvider"]')!;
    sel.value = 'codex';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('PUT', 'config', { delegateDefaultProvider: 'codex' }));
    const bad = container.querySelector<HTMLInputElement>('[data-setting="adhocIdleMinutes"]')!;
    bad.value = '-1';
    bad.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => expect(container.querySelector('[data-settings-result]')?.textContent).toContain('正整数'));
    expect(rpc.mock.calls.filter(([m]) => m === 'PUT')).toHaveLength(4);
  });

  it('groups ended adhoc runs under 委派 and batch-archives them one by one without deleting', async () => {
    const usageRun = { turns: 0, totalMs: null, inputTokens: null, outputTokens: null };
    const run = (id: string, extra: Record<string, unknown>) => ({ id, leadAgentId: `lead-${id}`, projectPath: '/x', status: 'ended' as const,
      planStatus: 'none' as const, createdAt: '', usage: usageRun, agentCount: 1, pendingGates: 0, ...extra });
    const st: StateDTO = { setup: { apiKeyConfigured: true, registration: {}, autoRegister: true }, me: 'me-lead', current: null, runs: [
      run('a1', { kind: 'adhoc', canManage: true }), run('a2', { kind: 'adhoc', canManage: true }),
      run('a3', { kind: 'adhoc', archived: true, canManage: true }), run('a5', { kind: 'adhoc', canManage: false }),
      run('p1', { kind: 'planned', planStatus: 'approved' }), run('a4', { kind: 'adhoc', status: 'active', upgradeStatus: 'pending' }),
    ] };
    const archived: string[] = [];
    const { container, rpc } = mountTab(async (method, path) => {
      const m = path.match(/^runs\/(\w+)\/archive$/);
      if (method === 'POST' && m) {
        if (m[1] === 'a2') throw new Error('git busy');
        archived.push(m[1]); return { ok: true };
      }
      return st;
    });
    await vi.waitFor(() => expect(container.querySelector('details.adhoc-ended')).not.toBeNull());
    const group = container.querySelector<HTMLDetailsElement>('details.adhoc-ended')!;
    expect(group.querySelector('summary')!.textContent).toContain('委派 · 已结束 (4)');
    expect(group.querySelectorAll('[data-run-card]').length).toBe(4);
    expect(group.textContent).toContain('清理已合并的 worktree 与分支');
    expect(group.querySelector('[data-archive-adhoc-hint]')!.textContent).toContain('另有 1 个');
    expect(container.querySelector('[data-run-card="p1"]')!.closest('details')).toBeNull();
    expect(container.querySelector('[data-run-card="a4"]')!.textContent).toContain('升级计划审批中');
    expect(container.querySelector('[data-run-card="a4"]')!.textContent).not.toContain('plan none');
    expect(container.querySelector('[data-run-card="p1"]')!.textContent).toContain('plan approved');
    const button = group.querySelector<HTMLButtonElement>('[data-act="archive-adhoc"]')!;
    expect(button.textContent).toContain('批量归档 (2)');
    button.click();
    await vi.waitFor(() => expect(container.querySelector('[data-archive-adhoc-result]')?.textContent).toContain('已归档 1'));
    const result = container.querySelector('[data-archive-adhoc-result]')!;
    expect(result.textContent).toContain('失败：a2 (git busy)');
    expect(result.classList.contains('err')).toBe(true);
    expect(archived).toEqual(['a1']);
    // Only the current session acts, never another run's lead; runs it cannot manage are skipped.
    const archiveCalls = rpc.mock.calls.filter(([m, p]) => m === 'POST' && String(p).endsWith('/archive'));
    expect(archiveCalls).toEqual([['POST', 'runs/a1/archive', { agentId: 'me-lead' }], ['POST', 'runs/a2/archive', { agentId: 'me-lead' }]]);
    expect(rpc.mock.calls.some(([, p]) => String(p).includes('delete'))).toBe(false);
  });

  it('disables batch archive when the viewer cannot manage any ended adhoc run', async () => {
    const usageRun = { turns: 0, totalMs: null, inputTokens: null, outputTokens: null };
    const st: StateDTO = { setup: { apiKeyConfigured: true, registration: {}, autoRegister: true }, me: null, current: null, runs: [
      { id: 'a1', leadAgentId: 'lead-a1', projectPath: '/x', status: 'ended', planStatus: 'none', createdAt: '', usage: usageRun,
        agentCount: 1, pendingGates: 0, kind: 'adhoc', canManage: false },
    ] };
    const { container, rpc } = mountTab(async () => st);
    await vi.waitFor(() => expect(container.querySelector('[data-act="archive-adhoc"]')).not.toBeNull());
    const button = container.querySelector<HTMLButtonElement>('[data-act="archive-adhoc"]')!;
    expect(button.disabled).toBe(true);
    expect(container.querySelector('[data-archive-adhoc-hint]')!.textContent).toContain('lead 会话');
    button.click();
    expect(rpc.mock.calls.some(([m]) => m === 'POST')).toBe(false);
  });

  it('warns about a dirty lead on a reviewed merge gate', async () => {
    const st = adhocState();
    st.current!.gates[0] = { ...st.current!.gates[0], unreviewed: false, leadDirty: true };
    const { container } = mountTab(async () => st);
    await vi.waitFor(() => expect(container.querySelector('button[data-type="gate"][data-id="8"]')).not.toBeNull());
    container.querySelector<HTMLElement>('button[data-type="gate"][data-id="8"]')!.click();
    expect(container.querySelector('[data-lead-dirty]')?.textContent).toContain('未提交改动');
    expect(container.querySelector('[data-unreviewed-gate]')).toBeNull();
  });

  it('chat card: unreviewed merge gate buttons call the gate and review endpoints', async () => {
    const st = adhocState();
    st.current!.gates[0].leadDirty = false;
    const rpc = vi.fn(async (_m: string, path: string) => (path.startsWith('state') ? st : { text: 'ok' }));
    const container = document.createElement('div');
    document.body.append(container);
    const card = renderTool(container, { toolName: 'mcp__coagent__request_merge', toolId: 't', toolInput: { worker: 'coder-1' },
      toolResult: { content: 'gate #8', isError: false }, status: 'completed', theme: 'light', project: null, sessionId: 's' },
    { rpc, openSession: () => {} });
    await vi.waitFor(() => expect(container.querySelector('[data-gate-review="8"]')).not.toBeNull());
    expect(container.textContent).toContain('先让 codex 审查');
    container.querySelector<HTMLButtonElement>('[data-gate-review="8"]')!.click();
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('POST', 'gates/8/review', {}));
    await vi.waitFor(() => expect(container.querySelector<HTMLButtonElement>('[data-gate-approve="8"]')?.disabled).toBe(false));
    container.querySelector<HTMLButtonElement>('[data-gate-approve="8"]')!.click();
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('POST', 'gates/8', { approve: true }));
    await vi.waitFor(() => expect(container.querySelector<HTMLButtonElement>('[data-gate-reject="8"]')?.disabled).toBe(false));
    container.querySelector<HTMLButtonElement>('[data-gate-reject="8"]')!.click();
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('POST', 'gates/8', { approve: false }));
    card.destroy();
  });

  it('shows Cross-Run Attention Bar, Untrusted Command Banner, and submits inline diff comments to request-changes', async () => {
    const st = adhocState();
    st.runs = [
      { ...st.current!.run, agentCount: 3, pendingGates: 1, pausedCount: 1, errorCount: 0, needsInputCount: 1 },
    ];
    st.pendingTrust = [
      { repoKey: '/repo/.git', repoPath: '/repo', kind: 'setup', commandHash: 'abcdef123456', command: 'npm ci' },
    ];
    st.current!.gates[0] = {
      ...st.current!.gates[0],
      snapshot: {
        ...st.current!.gates[0].snapshot!,
        verification: { command: 'npm test', exitCode: 1, passed: false, durationMs: 55, output: '1 failed', truncated: false },
      },
    };
    const { container, rpc } = mountTab(async (_m, p) => (p.startsWith('gates/8/diff') ? { diff: DIFF, truncated: false } : st));
    await vi.waitFor(() => expect(container.querySelector('[data-attention-bar]')).not.toBeNull());
    expect(container.querySelector('[data-attention-bar]')!.textContent).toContain('1 gate');
    expect(container.querySelector('[data-attention-bar]')!.textContent).toContain('1 needs you');
    expect(container.querySelector('[data-attention-bar]')!.textContent).toContain('1 paused');

    // Untrusted command banner -> click Trust command
    expect(container.querySelector('[data-trust-banner="0"]')!.textContent).toContain('npm ci');
    container.querySelector<HTMLButtonElement>('[data-act="trust-command"]')!.click();
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('POST', 'trusted-commands', {
      repoKey: '/repo/.git', kind: 'setup', commandHash: 'abcdef123456', command: 'npm ci',
    }));

    // Open merge gate -> verify FAIL badge is visible -> add inline comment -> Request changes button appears & posts
    container.querySelector<HTMLElement>('button[data-type="gate"][data-id="8"]')!.click();
    await vi.waitFor(() => expect(container.querySelector('[data-cad-verify="fail"]')).not.toBeNull());
    await vi.waitFor(() => expect(container.querySelector('[data-cad-add]')).not.toBeNull());
    const reqBtn = container.querySelector<HTMLButtonElement>('[data-comment-btn="8"]')!;
    expect(reqBtn.hidden).toBe(true);
    container.querySelector<HTMLButtonElement>('[data-cad-add]')!.click();
    container.querySelector<HTMLTextAreaElement>('.cad-editor textarea')!.value = 'Fix edge case';
    container.querySelector<HTMLButtonElement>('[data-cad-save]')!.click();
    expect(reqBtn.hidden).toBe(false);
    expect(reqBtn.textContent).toContain('1 comment');
    reqBtn.click();
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith('POST', 'gates/8/request-changes', {
      comments: [{ file: 'a.ts', line: 1, comment: 'Fix edge case' }],
      summary: null,
    }));
  });
});


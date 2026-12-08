import { describe, expect, it } from 'vitest';
import {
  buildSessionTree, countDescendants, defaultRunView, deliveryMark, firstWritableHelper, sessionTreeHtml, treeParents, visibleNodes,
} from '../src/frontend/sessionTree.js';
import type { AgentDTO, GateDTO, ReviewDTO, RunDetailDTO } from '../src/shared/protocol.js';

const usage = { turns: 2, totalMs: 1000, currentTurnMs: null, lastContextTokens: 1000, contextWindow: 200000, inputTokens: 10, outputTokens: 5 };
const agent = (id: string, role: string, extra: Partial<AgentDTO> = {}): AgentDTO => ({
  id, runId: 'r', role, provider: 'codex', providerSessionId: null, appSessionId: `app-${id}`, cwd: '/x', branch: null,
  worktreePath: null, status: 'reported', task: null, result: null, lastError: null, busy: false, activity: [], usage,
  replyToAgentId: 'lead', ...extra,
});
const review = (reviewer: string, subject: string, extra: Partial<ReviewDTO> = {}): ReviewDTO => ({
  id: 1, runId: 'r', subjectWorker: subject, round: 1, reviewerAgent: reviewer, provider: 'claude', status: 'passed', verdict: 'pass',
  findings: [], workerHead: 'h', createdAt: '', decidedAt: null, ...extra,
});
const gate = (extra: Partial<GateDTO>): GateDTO => ({
  id: 3, runId: 'r', kind: 'merge', requestedBy: 'lead', subjectAgent: 'coder-1', payload: '', status: 'pending', comment: null,
  createdAt: '', snapshot: null, ...extra,
});
const detail = (agents: AgentDTO[], extra: Partial<RunDetailDTO> = {}): RunDetailDTO => ({
  run: { id: 'r', leadAgentId: 'lead', projectPath: '/x', status: 'active', kind: 'adhoc', planStatus: 'none', createdAt: '',
    canManage: true, usage: { turns: 0, totalMs: null, inputTokens: null, outputTokens: null } },
  agents: [agent('lead', 'lead', { status: 'lead', provider: 'claude', replyToAgentId: null }), ...agents],
  messages: [], events: [], gates: [], reviews: [], ...extra,
});
const ids = (d: RunDetailDTO, overrides: Record<string, boolean> = {}) =>
  visibleNodes(buildSessionTree(d), overrides).map((n) => `${'  '.repeat(n.depth)}${n.agent.id}`);

describe('session tree model', () => {
  it('roots at the lead, nests by replyToAgentId and hangs reviewers under the writer they reviewed', () => {
    const d = detail([
      agent('coder-1', 'coder', { writable: true }),
      agent('helper-1', 'helper'),
      agent('helper-2', 'helper', { replyToAgentId: 'helper-1' }), // future multi-level delegation
      agent('reviewer-1', 'reviewer', { replyToAgentId: 'lead' }),
    ], { reviews: [review('reviewer-1', 'coder-1')] });
    const parents = treeParents(d);
    expect(parents.get('reviewer-1')).toMatchObject({ id: 'coder-1', relation: 'reviewer', label: 'review round 1 · pass' });
    expect(parents.get('helper-2')).toMatchObject({ id: 'helper-1', relation: 'delegate' });
    expect(ids(d, { 'coder-1': true, 'helper-1': true })).toEqual(['lead', '  coder-1', '    reviewer-1', '  helper-1', '    helper-2']);
    expect(countDescendants(buildSessionTree(d)!)).toBe(4);
  });

  it('falls back to the lead for missing or unknown parents and survives cycles', () => {
    const d = detail([
      agent('a', 'helper', { replyToAgentId: null }),
      agent('b', 'helper', { replyToAgentId: 'ghost' }),
      agent('c', 'helper', { replyToAgentId: 'd' }),
      agent('d', 'helper', { replyToAgentId: 'c' }),
    ]);
    const tree = buildSessionTree(d)!;
    const all = visibleNodes(tree, { c: true, d: true }).map((n) => n.agent.id);
    expect(all.sort()).toEqual(['a', 'b', 'c', 'd', 'lead']);
    expect(tree.children.map((n) => n.agent.id)).toEqual(expect.arrayContaining(['a', 'b']));
  });

  it('nests a handoff successor under its predecessor', () => {
    const d = detail([agent('coder-1', 'coder', { status: 'ended' }), agent('coder-2', 'coder', { status: 'running' })], {
      events: [{ id: 1, runId: 'r', agentId: 'coder-1', type: 'handoff', data: { from: 'coder-1', to: 'coder-2' }, createdAt: '' }],
    });
    expect(ids(d)).toEqual(['lead', '  coder-1', '    coder-2']); // expanded: active successor
  });

  it('expands branches with active agents or pending gates by default; finished branches stay folded', () => {
    const d = detail([
      agent('done', 'coder'), agent('done-rev', 'reviewer'),
      agent('busy', 'coder'), agent('busy-rev', 'reviewer', { status: 'running', busy: true }),
      agent('gated', 'coder'), agent('gated-rev', 'reviewer'),
    ], {
      reviews: [review('done-rev', 'done'), review('busy-rev', 'busy', { id: 2 }), review('gated-rev', 'gated', { id: 3 })],
      gates: [gate({ subjectAgent: 'gated-rev' })],
    });
    expect(ids(d)).toEqual(['lead', '  done', '  busy', '    busy-rev', '  gated', '    gated-rev']);
    // User overrides win both ways.
    expect(ids(d, { done: true, busy: false })).toEqual(['lead', '  done', '    done-rev', '  busy', '  gated', '    gated-rev']);
    expect(ids(d, { lead: false })).toEqual(['lead']);
  });

  it('defaults adhoc runs to the tree and planned runs to the timeline', () => {
    expect(defaultRunView({ kind: 'adhoc' })).toBe('tree');
    expect(defaultRunView({ kind: 'planned' })).toBe('timeline');
    expect(defaultRunView({})).toBe('timeline');
  });

  it('classifies result delivery', () => {
    expect(deliveryMark(agent('lead', 'lead', { status: 'lead' }))).toBeNull();
    expect(deliveryMark(agent('x', 'helper', { resultDeliveryPolicy: 'none', result: 'r' }))).toBe('silent');
    expect(deliveryMark(agent('x', 'helper', { deliveredResult: true, result: 'r' }))).toBe('delivered');
    expect(deliveryMark(agent('x', 'helper', { result: 'r' }))).toBe('undelivered');
    expect(deliveryMark(agent('x', 'helper', { status: 'running' }))).toBeNull();
  });

  it('finds the first writable helper only in adhoc runs', () => {
    const d = detail([agent('h', 'helper'), agent('c', 'coder', { writable: true })]);
    expect(firstWritableHelper(d)?.id).toBe('c');
    expect(firstWritableHelper({ ...d, run: { ...d.run, kind: 'planned' } })).toBeNull();
  });
});

describe('session tree html', () => {
  const d = detail([
    agent('coder-1', 'coder', { writable: true, unmergedWarning: true, result: 'Implemented <feature>\nmore', deliveredResult: true }),
    agent('helper-1', 'helper', { status: 'running', busy: true, task: 'look around', resultDeliveryPolicy: 'none', appSessionId: null }),
  ], { gates: [gate({ unreviewed: true })] });

  it('shows provider·id, role, writable badge, status, delivery, usage, summary and escaped text', () => {
    const html = sessionTreeHtml(d, { canManage: true, me: 'lead' });
    expect(html).toContain('codex·coder-1');
    expect(html).toContain('claude·lead');
    expect(html).toContain('data-writable="1">可写');
    expect(html).toContain('data-writable="0">只读');
    expect(html).toContain('data-delivery="delivered"');
    expect(html).toContain('data-delivery="silent"');
    expect(html).toContain('静默未送达');
    expect(html).toContain('2 turns');
    expect(html).toContain('Implemented &#60;feature&#62;');
    expect(html).not.toContain('<feature>');
    expect(html).toContain('未审合并待批');
    expect(html).toContain('data-unmerged="coder-1"');
    expect(html).toContain('待合并或放弃');
  });

  it('offers open session, stop receiving (not aborting) and abandon for unmerged writers', () => {
    const html = sessionTreeHtml(d, { canManage: true });
    expect(html).toContain('data-act="go" data-id="app-coder-1">打开会话');
    expect(html).toContain('data-act="tree-abandon" data-id="coder-1"');
    expect(html).not.toContain('data-act="tree-end" data-id="coder-1"');
    // helper-1 is mid-turn: the broker refuses to end it, so the button is disabled until the turn finishes.
    expect(html).not.toContain('data-act="tree-end" data-id="helper-1"');
    expect(html).toContain('data-act="tree-end" disabled title="当前轮次运行中，等待本轮结束后可停止接收结果"');
    const idle = sessionTreeHtml(detail([agent('helper-1', 'helper', { status: 'idle' })]), { canManage: true });
    expect(idle).toContain('data-act="tree-end" data-id="helper-1"');
    expect(idle).not.toContain('disabled');
    const busyWriter = sessionTreeHtml(detail([agent('c', 'coder', { busy: true, unmergedWarning: true })]), { canManage: true });
    expect(busyWriter).not.toContain('tree-abandon');
    expect(html).not.toContain('data-act="go" data-id="null"');
    expect(html).toContain('data-act="select" data-type="agent" data-id="coder-1"');
  });

  it('hides management actions when locked or not manageable, but keeps open session', () => {
    for (const opts of [{ canManage: true, locked: true }, { canManage: false }]) {
      const html = sessionTreeHtml(d, opts);
      expect(html).not.toContain('tree-end');
      expect(html).not.toContain('tree-abandon');
      expect(html).toContain('打开会话');
    }
  });

  it('renders a fold toggle with the descendant count', () => {
    const html = sessionTreeHtml(d, { overrides: { lead: false } });
    expect(html).toContain('data-act="tree-toggle" data-id="lead" data-expanded="0"');
    expect(html).toContain('▸ 2');
    expect(html).not.toContain('coder-1');
  });
});

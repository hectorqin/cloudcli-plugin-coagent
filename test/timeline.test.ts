import { describe, expect, it } from 'vitest';
import { buildTimeline, runEndedLabel, USER_LANE } from '../src/frontend/timeline.js';
import type { AgentDTO, RunDetailDTO } from '../src/shared/protocol.js';

const t = (s: number) => new Date(Date.UTC(2026, 10, 25, 9, 0, s)).toISOString();
const agent = (id: string, role: string, extra: Partial<AgentDTO> = {}): AgentDTO => ({
  id, runId: 'r', role, provider: 'claude', providerSessionId: null, appSessionId: null, cwd: '/x', branch: null,
  worktreePath: null, status: 'idle', task: null, result: null, lastError: null, busy: false, activity: [],
  usage: { turns: 0, totalMs: null, currentTurnMs: null, lastContextTokens: null, contextWindow: null, inputTokens: null, outputTokens: null },
  ...extra,
});

function detail(): RunDetailDTO {
  return {
    run: { id: 'r', leadAgentId: 'lead', projectPath: '/x', status: 'active', planStatus: 'approved', createdAt: t(0), usage: { turns: 0, totalMs: null, inputTokens: null, outputTokens: null } },
    agents: [agent('lead', 'lead', { status: 'lead' }), agent('coder-1', 'coder', { busy: true })],
    gates: [{ id: 1, runId: 'r', kind: 'plan', requestedBy: 'lead', subjectAgent: null, payload: 'p', status: 'approved', comment: null, createdAt: t(1), snapshot: null }],
    events: [
      { id: 1, runId: 'r', agentId: 'lead', type: 'run_started', data: {}, createdAt: t(0) },
      { id: 2, runId: 'r', agentId: 'lead', type: 'gate_opened', data: { gate: 1, kind: 'plan' }, createdAt: t(1) },
      { id: 3, runId: 'r', agentId: null, type: 'gate_decided', data: { gate: 1, status: 'approved' }, createdAt: t(2) },
      { id: 4, runId: 'r', agentId: 'lead', type: 'turn_start', data: {}, createdAt: t(3) },
      { id: 5, runId: 'r', agentId: 'coder-1', type: 'spawned', data: { provider: 'claude' }, createdAt: t(4) },
      { id: 6, runId: 'r', agentId: 'lead', type: 'turn_end', data: { ok: true }, createdAt: t(5) },
      { id: 7, runId: 'r', agentId: 'coder-1', type: 'turn_start', data: {}, createdAt: t(6) },
    ],
    messages: [
      { id: 1, runId: 'r', from: null, to: 'lead', kind: 'gate', body: 'The user APPROVED your plan (gate #1).', createdAt: t(2), deliveredAt: t(3), state: 'delivered', attempts: 1 },
      { id: 2, runId: 'r', from: 'lead', to: 'coder-1', kind: 'message', body: '\nwrite hello\nmore', createdAt: t(4), deliveredAt: t(4), state: 'delivered', attempts: 1 },
      { id: 3, runId: 'r', from: 'coder-1', to: 'lead', kind: 'result', body: 'done', createdAt: t(7), deliveredAt: null, state: 'queued', attempts: 0 },
    ],
  };
}

describe('buildTimeline', () => {
  const tl = buildTimeline(detail());

  it('puts the user first, then agents in order', () => {
    expect(tl.lanes.map((l) => l.id)).toEqual([USER_LANE, 'lead', 'coder-1']);
  });

  it('shows escaped-by-renderer review round labels on the subject worker lane', () => {
    const d = detail();
    d.reviews = [{
      id: 1, runId: 'r', subjectWorker: 'coder-1', round: 2, reviewerAgent: 'reviewer-x', provider: 'codex',
      status: 'blocked', verdict: 'block', findings: [], workerHead: 'abc', createdAt: t(8), decidedAt: t(9),
    }];
    d.agents.push(agent('reviewer-x', 'reviewer', { status: 'ended', provider: 'codex' }));
    expect(buildTimeline(d).lanes.find((l) => l.id === 'coder-1')!.sub).toContain('round 2 · block');
    expect(buildTimeline(d).lanes.find((l) => l.id === 'reviewer-x')).toMatchObject({
      parentId: 'coder-1', depth: 1, relation: 'review round 2 · block',
    });
    expect(buildTimeline(d).lanes.map((l) => l.id)).toEqual([USER_LANE, 'lead', 'coder-1', 'reviewer-x']);
  });

  it('orders rows chronologically and hides gate_decided (its message shows it)', () => {
    const labels = tl.rows.map((r) => (r.kind === 'tick' ? `tick@${r.lane}` : r.label));
    expect(labels).toEqual([
      'became lead', 'plan #1 · approved', 'plan approved', 'tick@1', 'spawned · claude', 'write hello', 'tick@1', 'tick@2', 'done',
    ]);
  });

  it('draws arrows between the right lanes and marks undelivered ones', () => {
    const result = tl.rows.find((r) => r.kind === 'arrow' && r.label === 'done');
    expect(result).toMatchObject({ from: 2, to: 1, tone: 'ok', pending: true });
    expect(tl.rows.find((r) => r.kind === 'arrow' && r.label === 'plan approved')).toMatchObject({ from: 0, to: 1, tone: 'accent' });
  });

  it('turns start/end into bars; a busy agent keeps an open bar', () => {
    expect(tl.bars).toEqual([
      { lane: 1, start: 3, end: 6, ok: true, kind: 'turn' },
      { lane: 2, start: 7, end: null, ok: true, kind: 'turn' },
    ]);
  });

  it('shows pauses, resumes and a handoff arrow from the old lane to the new one', () => {
    const d = detail();
    d.agents.push(agent('coder-2', 'coder', { provider: 'codex' }));
    d.events.push(
      { id: 8, runId: 'r', agentId: 'coder-1', type: 'paused', data: { reason: 'usage limit', resumeAt: '2026-11-26T19:14:00.000Z' }, createdAt: t(8) },
      { id: 9, runId: 'r', agentId: 'coder-1', type: 'resumed', data: { by: 'auto' }, createdAt: t(9) },
      { id: 10, runId: 'r', agentId: 'coder-1', type: 'agent_ended', data: { by: 'lead', handoff: 'coder-2' }, createdAt: t(10) },
      { id: 11, runId: 'r', agentId: 'coder-2', type: 'spawned', data: { provider: 'codex', handoffFrom: 'coder-1' }, createdAt: t(10) },
      { id: 12, runId: 'r', agentId: 'coder-1', type: 'handoff', data: { from: 'coder-1', to: 'coder-2', provider: 'codex' }, createdAt: t(10) },
    );
    const rows = buildTimeline(d).rows;
    expect(rows.find((r) => r.kind === 'node' && r.label === 'paused (usage limit) until 19:14 UTC')).toMatchObject({ lane: 2, tone: 'warn' });
    expect(rows.find((r) => r.kind === 'node' && r.label === 'auto-resumed')).toBeTruthy();
    expect(rows.find((r) => r.kind === 'node' && r.label === 'ended (handed off)')).toBeTruthy();
    expect(rows.find((r) => r.kind === 'node' && r.label === 'took over from coder-1 · codex')).toMatchObject({ lane: 3 });
    expect(rows.find((r) => r.kind === 'arrow' && r.label === 'handoff → coder-2 · codex'))
      .toMatchObject({ from: 2, to: 3, tone: 'accent', pending: false, ref: { type: 'event', id: 12 } });
    expect(buildTimeline(d).lanes.find((l) => l.id === 'coder-2')).toMatchObject({
      parentId: 'coder-1', depth: 1, relation: 'handoff successor',
    });
  });

  it('shows persistent workspace cleanup failures on the worker lane', () => {
    const d = detail();
    d.events.push({ id: 8, runId: 'r', agentId: 'coder-1', type: 'workspace_cleanup_failed',
      data: { kind: 'project', target: '/x-worktrees/coder-1', action: 'archive', error: 'host offline' }, createdAt: t(8) });
    expect(buildTimeline(d).rows.find((row) => row.kind === 'node' && row.label === 'workspace archive failed: host offline'))
      .toMatchObject({ lane: 2, tone: 'error' });
  });

  it('shows the Antigravity ToS warning event on its worker lane', () => {
    const d = detail();
    d.agents[1].provider = 'antigravity';
    d.events.push({ id: 8, runId: 'r', agentId: 'coder-1', type: 'provider_warning',
      data: { provider: 'antigravity', warning: 'risk' }, createdAt: t(8) });
    expect(buildTimeline(d).rows.find((row) => row.kind === 'node' && row.label === 'antigravity ToS risk warning'))
      .toMatchObject({ lane: 2, tone: 'warn' });
  });

  it('filters both lanes and their messages/events before layout', () => {
    const d = detail();
    d.agents.push(agent('reviewer-x', 'reviewer'));
    d.messages.push({ id: 4, runId: 'r', from: 'reviewer-x', to: 'lead', kind: 'message', body: 'hidden review',
      createdAt: t(8), deliveredAt: t(8), state: 'delivered', attempts: 1 });
    d.events.push({ id: 8, runId: 'r', agentId: 'reviewer-x', type: 'spawned', data: { provider: 'claude' }, createdAt: t(8) });
    const tl = buildTimeline(d, { includeAgents: new Set(['lead', 'coder-1']) });
    expect(tl.lanes.map((l) => l.id)).toEqual([USER_LANE, 'lead', 'coder-1']);
    expect(tl.rows.some((r) => r.kind !== 'tick' && r.label.includes('hidden review'))).toBe(false);
    expect(tl.rows.some((r) => r.kind !== 'tick' && r.label === 'spawned · claude' && 'lane' in r && r.lane === 0)).toBe(false);
  });

  it('closes a dangling bar when the agent is no longer busy', () => {
    const d = detail();
    d.agents[1].busy = false;
    expect(buildTimeline(d).bars[1].end).toBe(8);
  });

  it('labels adhoc delegations, unreviewed merges, sent-for-review gates and idle endings', () => {
    const d = detail();
    d.run.kind = 'adhoc';
    d.gates.push({ id: 2, runId: 'r', kind: 'merge', requestedBy: 'lead', subjectAgent: 'coder-1', payload: '', status: 'expired',
      comment: 'sent for review', createdAt: t(8), snapshot: null, unreviewed: true });
    d.gates.push({ id: 3, runId: 'r', kind: 'plan', requestedBy: 'lead', subjectAgent: null, payload: '', status: 'pending',
      comment: null, createdAt: t(8), snapshot: null });
    d.events.push(
      { id: 20, runId: 'r', agentId: 'coder-1', type: 'spawned', data: { provider: 'codex', requestId: 'delegate-1' }, createdAt: t(8) },
      { id: 21, runId: 'r', agentId: 'lead', type: 'gate_opened', data: { gate: 2, kind: 'merge', subject: 'coder-1' }, createdAt: t(9) },
      { id: 22, runId: 'r', agentId: 'lead', type: 'gate_opened', data: { gate: 3, kind: 'plan' }, createdAt: t(9) },
      { id: 23, runId: 'r', agentId: 'lead', type: 'run_ended', data: { reason: 'adhoc_idle' }, createdAt: t(10) },
    );
    const labels = buildTimeline(d).rows.flatMap((r) => (r.kind === 'tick' ? [] : [r.label]));
    expect(labels).toContain('delegated · codex');
    expect(labels).toContain('unreviewed merge coder-1 #2 · sent for review');
    expect(labels).toContain('upgrade plan #3 · pending');
    expect(labels).toContain('ended (idle timeout, adhoc_idle)');
    expect(runEndedLabel({})).toBe('ended the run');
    expect(runEndedLabel({ nextPhase: 'r2' })).toBe('ended → next phase r2');
  });
});

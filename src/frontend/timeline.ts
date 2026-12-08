/**
 * Pure layout for the swimlane timeline: turns run state into lanes, ordered rows and turn bars.
 * Rows are ordinal (one per item, oldest first), not proportional to wall time, so bursts stay readable.
 */
import type { AgentDTO, EventDTO, MessageDTO, RunDetailDTO } from '../shared/protocol.js';
import { utcClock as clock } from './clock.js';

export const USER_LANE = '__user';

export interface Lane {
  id: string;
  label: string;
  sub: string;
  /** Grouping is visual only: reviewer and handoff lanes remain first-class timeline lanes. */
  parentId?: string;
  relation?: string;
  depth?: number;
}

export type Tone = 'neutral' | 'ok' | 'accent' | 'warn' | 'error' | 'muted';

export type Ref =
  | { type: 'message'; id: number }
  | { type: 'gate'; id: number }
  | { type: 'event'; id: number };

export type Row =
  | { kind: 'arrow'; ts: string; from: number; to: number; label: string; tone: Tone; pending: boolean; ref: Ref }
  | { kind: 'node'; ts: string; lane: number; label: string; tone: Tone; shape: 'dot' | 'diamond' | 'square'; ref: Ref }
  | { kind: 'tick'; ts: string; lane: number };

/** `turn`: a session working; `wait`: the lead blocked in wait_for_agents. */
export interface Bar { lane: number; start: number; end: number | null; ok: boolean; kind: 'turn' | 'wait' }

export interface Timeline { lanes: Lane[]; rows: Row[]; bars: Bar[] }

export interface TimelineOptions { includeAgents?: ReadonlySet<string> }

const firstLine = (s: string) => s.split('\n').find((l) => l.trim())?.trim() ?? '';


/** Agents whose work is not safely summarised into a folded row. */
export function laneMustStayExpanded(a: AgentDTO, d: RunDetailDTO): boolean {
  return a.role === 'lead' || !['reported', 'merged', 'ended'].includes(a.status)
    || d.gates.some((g) => g.status === 'pending' && (g.subjectAgent === a.id || g.requestedBy === a.id));
}

function groupedAgents(d: RunDetailDTO, include?: ReadonlySet<string>): { agent: AgentDTO; parentId?: string; relation?: string; depth: number }[] {
  const agents = d.agents.filter((a) => !include || include.has(a.id));
  const present = new Set(agents.map((a) => a.id));
  const parent = new Map<string, { id: string; relation: string }>();
  for (const review of d.reviews ?? []) {
    if (review.reviewerAgent && present.has(review.reviewerAgent) && present.has(review.subjectWorker)) {
      parent.set(review.reviewerAgent, { id: review.subjectWorker, relation: `review round ${review.round} · ${review.verdict ?? review.status}` });
    }
  }
  for (const event of d.events) {
    if (event.type !== 'handoff') continue;
    const from = String(event.data.from ?? event.agentId ?? '');
    const to = String(event.data.to ?? '');
    if (present.has(from) && present.has(to) && !parent.has(to)) parent.set(to, { id: from, relation: 'handoff successor' });
  }
  const children = new Map<string, AgentDTO[]>();
  const roots: AgentDTO[] = [];
  for (const agent of agents) {
    const p = parent.get(agent.id);
    if (p && p.id !== agent.id) {
      const xs = children.get(p.id) ?? [];
      xs.push(agent);
      children.set(p.id, xs);
    } else roots.push(agent);
  }
  const out: { agent: AgentDTO; parentId?: string; relation?: string; depth: number }[] = [];
  const seen = new Set<string>();
  const add = (agent: AgentDTO, depth: number) => {
    if (seen.has(agent.id)) return;
    seen.add(agent.id);
    const p = parent.get(agent.id);
    out.push({ agent, ...(p ? { parentId: p.id, relation: p.relation } : {}), depth });
    for (const child of children.get(agent.id) ?? []) add(child, depth + 1);
  };
  for (const agent of roots) add(agent, 0);
  // Defensive fallback for malformed/cyclic relationship data.
  for (const agent of agents) add(agent, 0);
  return out;
}

export function buildTimeline(d: RunDetailDTO, options: TimelineOptions = {}): Timeline {
  const lanes: Lane[] = [{ id: USER_LANE, label: 'You', sub: 'approvals & messages' }];
  for (const { agent: a, parentId, relation, depth } of groupedAgents(d, options.includeAgents)) {
    const rounds = (d.reviews ?? []).filter((r) => r.subjectWorker === a.id)
      .map((r) => `round ${r.round} · ${r.verdict ?? r.status}`).join(' · ');
    lanes.push({ id: a.id, label: a.id, sub: `${a.role} · ${a.provider}${relation ? ` · ${relation}` : ''}${rounds ? ` · ${rounds}` : ''}`,
      ...(parentId ? { parentId, relation } : {}), depth });
  }
  const laneIndexes = new Map(lanes.map((lane, i) => [lane.id, i]));
  const laneOf = (id: string | null) => {
    return laneIndexes.get(id ?? USER_LANE) ?? -1;
  };
  const gateById = new Map(d.gates.map((g) => [g.id, g]));

  type Entry = { ts: string; order: number; row: Row | null; ev?: EventDTO };
  const entries: Entry[] = [];

  for (const m of d.messages) {
    const from = laneOf(m.from), to = laneOf(m.to);
    if (from < 0 || to < 0) continue;
    entries.push({ ts: m.createdAt, order: 1, row: messageRow(m, from, to) });
  }

  for (const e of d.events) {
    const lane = laneOf(e.agentId);
    if (lane < 0) continue;
    const ref: Ref = { type: 'event', id: e.id };
    let row: Row | null = null;
    switch (e.type) {
      case 'run_started': row = { kind: 'node', ts: e.createdAt, lane, label: 'became lead', tone: 'accent', shape: 'square', ref }; break;
      case 'run_ended': row = { kind: 'node', ts: e.createdAt, lane, label: runEndedLabel(e.data), tone: 'muted', shape: 'square', ref }; break;
      case 'spawned': row = { kind: 'node', ts: e.createdAt, lane, label: e.data.handoffFrom ? `took over from ${String(e.data.handoffFrom)} · ${String(e.data.provider ?? '')}`
        : `${e.data.requestId ? 'delegated' : 'spawned'} · ${String(e.data.provider ?? '')}`, tone: 'accent', shape: 'square', ref }; break;
      case 'gate_opened': {
        const g = gateById.get(Number(e.data.gate));
        const status = g?.status ?? 'pending';
        const what = e.data.kind === 'plan' ? `${d.run.kind === 'adhoc' ? 'upgrade plan' : 'plan'} #${e.data.gate}` : e.data.kind === 'budget'
          ? `budget ${e.data.requestId ? 'delegation' : 'spawn'} #${e.data.gate}`
          : `${g?.unreviewed || e.data.unreviewed ? 'unreviewed ' : ''}merge ${String(e.data.subject ?? '')} #${e.data.gate}`;
        const shown = status === 'expired' && g?.comment === 'sent for review' ? 'sent for review' : status;
        row = {
          kind: 'node', ts: e.createdAt, lane, label: `${what} · ${shown}`, shape: 'diamond',
          tone: status === 'pending' ? 'warn' : status === 'approved' ? 'ok' : 'error', ref: { type: 'gate', id: Number(e.data.gate) },
        };
        break;
      }
      case 'merge':
        row = e.data.ok
          ? { kind: 'node', ts: e.createdAt, lane, label: `merged ${String(e.data.commit ?? '').slice(0, 7)}`, tone: 'ok', shape: 'dot', ref }
          : { kind: 'node', ts: e.createdAt, lane, label: `merge failed: ${String(e.data.reason ?? '')}`, tone: 'error', shape: 'dot', ref };
        break;
      case 'agent_ended':
        row = { kind: 'node', ts: e.createdAt, lane, label: e.data.handoff ? 'ended (handed off)' : 'ended', tone: 'muted', shape: 'square', ref };
        break;
      case 'agent_reopened':
        row = { kind: 'node', ts: e.createdAt, lane, label: 'reopened for rework', tone: 'accent', shape: 'square', ref };
        break;
      case 'handoff':
        // An arrow from the old worker's lane to the worker that took over.
        if (laneOf(String(e.data.to ?? '')) < 0) { row = null; break; }
        row = {
          kind: 'arrow', ts: e.createdAt, from: lane, to: laneOf(String(e.data.to ?? '')), tone: 'accent', pending: false, ref,
          label: `handoff → ${String(e.data.to ?? '')} · ${String(e.data.provider ?? '')}`,
        };
        break;
      case 'paused':
        row = { kind: 'node', ts: e.createdAt, lane, label: `paused (${String(e.data.reason ?? 'limit')}) until ${clock(e.data.resumeAt, '?')}`, tone: 'warn', shape: 'dot', ref };
        break;
      case 'resumed':
        row = { kind: 'node', ts: e.createdAt, lane, label: e.data.by === 'user' ? 'resumed by you' : 'auto-resumed', tone: 'accent', shape: 'dot', ref };
        break;
      case 'provider_warning':
        row = { kind: 'node', ts: e.createdAt, lane, label: `${String(e.data.provider ?? 'provider')} ToS risk warning`, tone: 'warn', shape: 'diamond', ref };
        break;
      case 'resume_cancelled': row = { kind: 'node', ts: e.createdAt, lane, label: 'auto-resume cancelled', tone: 'muted', shape: 'dot', ref }; break;
      case 'workspace_archived': row = { kind: 'node', ts: e.createdAt, lane, label: 'workspace archived', tone: 'muted', shape: 'square', ref }; break;
      case 'workspace_deleted': row = { kind: 'node', ts: e.createdAt, lane, label: 'workspace deleted', tone: 'muted', shape: 'square', ref }; break;
      case 'workspace_cleanup_failed': row = { kind: 'node', ts: e.createdAt, lane, label: `workspace ${String(e.data.action ?? 'cleanup')} failed: ${String(e.data.error ?? 'unknown error')}`, tone: 'error', shape: 'square', ref }; break;
      case 'branches_deleted': row = { kind: 'node', ts: e.createdAt, lane, label: `deleted ${Array.isArray(e.data.deleted) ? e.data.deleted.length : 0} merged branch(es)`, tone: 'muted', shape: 'square', ref }; break;
      case 'recovered': {
        const label = e.data.status === 'interrupted' ? 'interrupted (broker restart)'
          : e.data.status === 'resumed' ? 'resumed'
            : e.data.status === 'detached' ? 'still running after broker restart'
              : e.data.status === 'finished' ? 'turn finished (after restart)'
            : `re-queued ${Array.isArray(e.data.requeued) ? e.data.requeued.length : 0} message(s) after restart`;
        row = { kind: 'node', ts: e.createdAt, lane, label, tone: e.data.status === 'resumed' ? 'accent' : 'warn', shape: 'dot', ref };
        break;
      }
      case 'turn_start':
      case 'turn_end':
      case 'wait_start':
      case 'wait_end':
        row = { kind: 'tick', ts: e.createdAt, lane };
        break;
      case 'gate_decided':
        row = null; // the decision is shown by the You → lead message that carries it
        break;
    }
    entries.push({ ts: e.createdAt, order: e.type === 'turn_end' || e.type === 'wait_end' ? 2 : 0, row, ev: e });
  }

  // Stable chronological order; at equal timestamps: turn starts/nodes, then messages, then turn ends.
  entries.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.order - b.order));

  const rows: Row[] = [];
  const bars: Bar[] = [];
  const open = new Map<string, Bar>();
  for (const en of entries) {
    if (!en.row) continue;
    const idx = rows.length;
    rows.push(en.row);
    const t = en.ev?.type;
    const lane = (en.row as { lane?: number }).lane ?? -1;
    if (t === 'turn_start' || t === 'wait_start') {
      const bar: Bar = { lane, start: idx, end: null, ok: true, kind: t === 'turn_start' ? 'turn' : 'wait' };
      open.set(`${bar.kind}:${lane}`, bar);
      bars.push(bar);
    } else if (t === 'turn_end' || t === 'wait_end') {
      const key = `${t === 'turn_end' ? 'turn' : 'wait'}:${lane}`;
      const bar = open.get(key);
      if (bar) { bar.end = idx; bar.ok = en.ev!.data.ok !== false; open.delete(key); }
    }
  }
  // An unfinished bar is either still going or was lost (e.g. broker restart).
  for (const bar of open.values()) {
    const agent = d.agents.find((a) => a.id === lanes[bar.lane].id);
    if (bar.kind === 'turn' ? !agent?.busy : false) bar.end = rows.length - 1;
  }
  return { lanes, rows, bars };
}

/** `run_ended` node label; an ad-hoc run closed by its idle timer says so. */
export function runEndedLabel(data: Record<string, unknown>): string {
  if (data.reason === 'adhoc_idle') return 'ended (idle timeout, adhoc_idle)';
  if (data.nextPhase) return `ended → next phase ${String(data.nextPhase)}`;
  return 'ended the run';
}

function messageRow(m: MessageDTO, from: number, to: number): Row {
  const ref: Ref = { type: 'message', id: m.id };
  if (m.kind === 'system') {
    return { kind: 'node', ts: m.createdAt, lane: to, label: firstLine(m.body), tone: /fail/i.test(m.body) ? 'error' : 'muted', shape: 'dot', ref };
  }
  const tone: Tone = m.kind === 'result' ? 'ok' : m.kind === 'gate' ? (/REJECTED|FAILED/.test(m.body) ? 'error' : 'accent') : 'neutral';
  const label = m.kind === 'gate' ? gateLabel(m.body) : firstLine(m.body);
  return { kind: 'arrow', ts: m.createdAt, from, to, label, tone, pending: m.state ? m.state === 'queued' || m.state === 'dispatching' : !m.deliveredAt, ref };
}

function gateLabel(body: string): string {
  if (/APPROVED your plan/.test(body)) return 'plan approved';
  if (/REJECTED your plan/.test(body)) return 'plan rejected';
  if (/merge FAILED/.test(body)) return 'merge approved, but failed';
  if (/approved the merge/.test(body)) return 'merge approved';
  if (/REJECTED merging/.test(body)) return 'merge rejected';
  return firstLine(body);
}

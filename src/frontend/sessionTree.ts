/**
 * Session tree for the CoAgent tab (FLEXIBLE-DELEGATION §3.10 B): the run's lead at the root, the helpers/workers it
 * delegated to below it, and each structured-review reviewer under the writer it reviewed. Pure functions: the model is
 * built from a RunDetailDTO and rendered as an HTML string; index.ts wires the clicks.
 */
import type { AgentDTO, GateDTO, RunDTO, RunDetailDTO } from '../shared/protocol.js';
import { laneUsageHtml } from './usage.js';

export type TreeRelation = 'lead' | 'delegate' | 'reviewer' | 'handoff';

export interface SessionTreeNode {
  agent: AgentDTO;
  relation: TreeRelation;
  /** Short explanation of the edge to the parent ("review round 1 · pass", "handoff successor"). */
  relationLabel: string | null;
  depth: number;
  children: SessionTreeNode[];
  /** This agent is working or otherwise not finished. */
  active: boolean;
  /** A pending gate is about this agent (requested by it or about it). */
  pendingGate: boolean;
  /** Default fold state: expanded when its subtree holds an active agent or a pending gate. */
  defaultExpanded: boolean;
}

export type RunViewMode = 'tree' | 'timeline';

const FINISHED = new Set(['reported', 'merged', 'ended']);

export function agentActive(a: AgentDTO): boolean {
  return a.busy || !FINISHED.has(a.status);
}

/** adhoc runs open on the session tree, planned ones on the swimlane timeline. Both can switch. */
export function defaultRunView(run: Pick<RunDTO, 'kind'>): RunViewMode {
  return run.kind === 'adhoc' ? 'tree' : 'timeline';
}

/**
 * Parent of every agent: a structured-review reviewer hangs under the writer it reviewed; otherwise `replyToAgentId`
 * (the agent that delegated it, which allows deeper delegation later); otherwise a handoff successor hangs under its
 * predecessor; anything left goes under the lead. Unknown or self parents fall back to the lead.
 */
export function treeParents(d: RunDetailDTO): Map<string, { id: string; relation: TreeRelation; label: string | null }> {
  const lead = d.run.leadAgentId;
  const present = new Set(d.agents.map((a) => a.id));
  const out = new Map<string, { id: string; relation: TreeRelation; label: string | null }>();
  for (const review of d.reviews ?? []) {
    if (review.reviewerAgent && present.has(review.reviewerAgent) && present.has(review.subjectWorker)
      && review.reviewerAgent !== review.subjectWorker) {
      out.set(review.reviewerAgent, { id: review.subjectWorker, relation: 'reviewer',
        label: `review round ${review.round} · ${review.verdict ?? review.status}` });
    }
  }
  const handoffs = new Map<string, string>();
  for (const event of d.events) {
    if (event.type !== 'handoff') continue;
    const from = String(event.data.from ?? event.agentId ?? '');
    const to = String(event.data.to ?? '');
    if (present.has(from) && present.has(to) && from !== to) handoffs.set(to, from);
  }
  for (const a of d.agents) {
    if (a.id === lead || out.has(a.id)) continue;
    const reply = a.replyToAgentId;
    const handoffFrom = handoffs.get(a.id);
    if (handoffFrom) out.set(a.id, { id: handoffFrom, relation: 'handoff', label: 'handoff successor' });
    else if (reply && reply !== a.id && present.has(reply)) out.set(a.id, { id: reply, relation: 'delegate', label: null });
    else if (present.has(lead)) out.set(a.id, { id: lead, relation: 'delegate', label: null });
  }
  return out;
}

/** The tree rooted at the run's lead. Agents unreachable from it (cycles, no lead row) are appended under the root. */
export function buildSessionTree(d: RunDetailDTO): SessionTreeNode | null {
  const byId = new Map(d.agents.map((a) => [a.id, a]));
  const leadAgent = byId.get(d.run.leadAgentId);
  if (!leadAgent) return null;
  const parents = treeParents(d);
  const children = new Map<string, AgentDTO[]>();
  for (const a of d.agents) {
    const p = parents.get(a.id);
    if (!p) continue;
    const list = children.get(p.id) ?? [];
    list.push(a);
    children.set(p.id, list);
  }
  const pendingGates = d.gates.filter((g) => g.status === 'pending');
  const hasPending = (id: string) => pendingGates.some((g) => g.subjectAgent === id || (g.requestedBy === id && g.kind !== 'plan'));
  const seen = new Set<string>();
  const make = (a: AgentDTO, depth: number): SessionTreeNode => {
    seen.add(a.id);
    const p = parents.get(a.id);
    const node: SessionTreeNode = {
      agent: a, relation: a.id === d.run.leadAgentId ? 'lead' : p?.relation ?? 'delegate', relationLabel: p?.label ?? null,
      depth, children: [], active: a.id !== d.run.leadAgentId && agentActive(a), pendingGate: hasPending(a.id), defaultExpanded: false,
    };
    for (const child of children.get(a.id) ?? []) if (!seen.has(child.id)) node.children.push(make(child, depth + 1));
    return node;
  };
  const root = make(leadAgent, 0);
  for (const a of d.agents) if (!seen.has(a.id)) root.children.push(make(a, 1));
  const mark = (node: SessionTreeNode) => {
    node.children.forEach(mark);
    node.defaultExpanded = node.relation === 'lead' || node.children.some(subtreeHot);
  };
  mark(root);
  return root;
}

function subtreeHot(node: SessionTreeNode): boolean {
  return node.active || node.pendingGate || node.children.some(subtreeHot);
}

export function isExpanded(node: SessionTreeNode, overrides: Readonly<Record<string, boolean>>): boolean {
  return overrides[node.agent.id] ?? node.defaultExpanded;
}

/** Visible rows, depth first, honouring fold overrides. */
export function visibleNodes(root: SessionTreeNode | null, overrides: Readonly<Record<string, boolean>> = {}): SessionTreeNode[] {
  if (!root) return [];
  const out: SessionTreeNode[] = [];
  const walk = (node: SessionTreeNode) => {
    out.push(node);
    if (isExpanded(node, overrides)) node.children.forEach(walk);
  };
  walk(root);
  return out;
}

export function countDescendants(node: SessionTreeNode): number {
  return node.children.reduce((n, c) => n + 1 + countDescendants(c), 0);
}

export type DeliveryMark = 'delivered' | 'silent' | 'undelivered' | null;

/** Delivery of an agent's result to the agent that delegated it. Lead / no result yet → null. */
export function deliveryMark(a: AgentDTO): DeliveryMark {
  if (a.role === 'lead' || a.status === 'lead') return null;
  if (a.resultDeliveryPolicy === 'none') return 'silent';
  if (a.deliveredResult) return 'delivered';
  return a.result || a.status === 'reported' ? 'undelivered' : null;
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, Math.max(1, n - 1))}…` : s);
const firstLine = (s: string | null | undefined) => (s ?? '').split('\n').find((l) => l.trim())?.trim() ?? '';

export interface SessionTreeViewOptions {
  overrides?: Readonly<Record<string, boolean>>;
  selectedId?: string | null;
  me?: string | null;
  /** Run ending/ended: no actions. */
  locked?: boolean;
  /** The viewer may manage this run (lead or phase chain). */
  canManage?: boolean;
  /** Whether the CloudCLI host supports aborting running turns (C3). */
  canAbort?: boolean;
}

function deliveryBadge(a: AgentDTO): string {
  const mark = deliveryMark(a);
  if (mark === 'silent') return '<span class="badge t-muted" data-delivery="silent" title="notify: none — results are not pushed to the lead">静默未送达</span>';
  if (mark === 'delivered') return '<span class="badge t-ok" data-delivery="delivered">已送达</span>';
  if (mark === 'undelivered') return '<span class="badge t-warn" data-delivery="undelivered">未送达</span>';
  return '';
}

function nodeActions(a: AgentDTO, opts: SessionTreeViewOptions): string {
  const open = a.appSessionId ? `<button data-act="go" data-id="${esc(a.appSessionId)}">打开会话</button>` : '';
  if (a.role === 'lead' || opts.locked || !opts.canManage || ['merged', 'ended'].includes(a.status)) return open;
  const unmerged = a.unmergedWarning === true;
  const abortBtn = a.busy && opts.canAbort
    ? `<button data-act="abort-agent" data-id="${esc(a.id)}" title="中止当前正在运行的轮次">中止轮次</button>`
    : '';
  // When C3 sessionAbort is supported, busy workers can be aborted & ended; otherwise keep disabled fallback.
  const stop = unmerged ? '' : a.busy
    ? opts.canAbort
      ? `<button class="danger" data-act="tree-end" data-id="${esc(a.id)}" data-abort="1" title="中止当前轮次并结束该 worker，释放槽位">中止并结束</button>`
      : '<button data-act="tree-end" disabled title="当前轮次运行中，等待本轮结束后可停止接收结果">停止接收结果</button>'
    : `<button data-act="tree-end" data-id="${esc(a.id)}" title="结束它并释放槽位，不再接收它的结果（只在两轮之间可用）">停止接收结果</button>`;
  const abandon = unmerged && !a.busy
    ? `<button class="danger" data-act="tree-abandon" data-id="${esc(a.id)}" title="放弃合并并释放 worker 槽位；worktree 与分支保留">放弃（释放槽位）</button>` : '';
  return `${open}${abortBtn}${stop}${abandon}`;
}

function nodeHtml(node: SessionTreeNode, opts: SessionTreeViewOptions, gates: GateDTO[]): string {
  const a = node.agent;
  const overrides = opts.overrides ?? {};
  const expanded = isExpanded(node, overrides);
  const count = countDescendants(node);
  const toggle = node.children.length
    ? `<button class="tree-toggle" data-act="tree-toggle" data-id="${esc(a.id)}" data-expanded="${expanded ? '1' : '0'}" title="${expanded ? '折叠' : '展开'}">${expanded ? '▾' : '▸'} ${count}</button>`
    : '<span class="tree-toggle-spacer"></span>';
  const writable = a.role === 'lead' ? '' : a.writable
    ? '<span class="badge t-warn" data-writable="1">可写</span>' : '<span class="badge" data-writable="0">只读</span>';
  const summary = clip(firstLine(a.result) || firstLine(a.task), 160);
  const pendingMerge = gates.find((g) => g.status === 'pending' && g.kind === 'merge' && g.subjectAgent === a.id);
  const relation = node.relation === 'reviewer' ? 'reviewer' : node.relation === 'handoff' ? 'handoff' : null;
  const unmerged = a.unmergedWarning ? `<div class="sub tree-warn" data-unmerged="${esc(a.id)}">⚠ 待合并或放弃：可写 worker 已汇报但尚未合并，仍占用 worktree。</div>` : '';
  return `<div class="tree-node${opts.selectedId === a.id ? ' selected' : ''}${opts.me === a.id ? ' me' : ''}" data-tree-node="${esc(a.id)}" style="--depth:${node.depth}">
    <div class="row">${toggle}
      <span class="grow tree-main" data-act="select" data-type="agent" data-id="${esc(a.id)}">
        <b>${esc(a.provider)}·${esc(a.id)}</b> <span class="sub">${esc(a.role)}${relation ? ` · ${esc(node.relationLabel ?? relation)}` : ''}${opts.me === a.id ? ' · this session' : ''}</span>
        ${writable} <span class="badge b-${esc(a.status)}">${a.busy ? '<span class="spin"></span> ' : ''}${esc(a.status)}</span>
        ${a.needsInput ? '<span class="badge b-pending" data-needs-input="1" title="该会话正等待你在 CloudCLI 中审批权限请求">Needs you</span>' : ''}
        ${deliveryBadge(a)}${pendingMerge ? ` <span class="badge b-pending">${pendingMerge.unreviewed ? '未审合并待批' : '合并待批'}</span>` : ''}
      </span>${nodeActions(a, opts)}</div>
    ${laneUsageHtml(a.usage)}${summary ? `<div class="sub tree-summary">${esc(summary)}</div>` : ''}${unmerged}</div>`;
}

export function sessionTreeHtml(d: RunDetailDTO, opts: SessionTreeViewOptions = {}): string {
  const root = buildSessionTree(d);
  if (!root) return '<div class="pad sub">No lead agent in this run.</div>';
  const rows = visibleNodes(root, opts.overrides ?? {});
  return `<div class="session-tree" data-session-tree>${rows.map((n) => nodeHtml(n, opts, d.gates)).join('')}</div>`;
}

/** The first writable non-lead agent of an adhoc run (the one that triggers the one-time worktree notice). */
export function firstWritableHelper(d: RunDetailDTO): AgentDTO | null {
  if (d.run.kind !== 'adhoc') return null;
  return d.agents.find((a) => a.id !== d.run.leadAgentId && a.writable === true) ?? null;
}

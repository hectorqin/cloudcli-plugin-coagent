/** Message queueing, dispatch leases, inbox delivery, and wait-for-agents aggregation. */
import type { AgentDTO, MessageDTO, ToolResponse } from '../shared/protocol.js';
import { fail, formatInbox, groupBy } from './helpers.js';
import { formatUtc } from './quota.js';
import { BrokerFeature, type FeatureContext } from './feature.js';

const BACKOFF_MIN = 3_000;
const BACKOFF_MAX = 60_000;
const LEASE_MS = 15_000;
const NO_DELIVERY = new Set(['merged', 'ended', 'interrupted', 'paused']);
const FINISHED_STATUSES = new Set(['idle', 'reported', 'merged', 'error', 'ended', 'interrupted']);
const READONLY_ROLES = new Set(['planner', 'reviewer']);
const MAX_WORKERS = 4;
export const DISPATCH_LEASE_MS = 120_000;

export class DeliveryService extends BrokerFeature {
  constructor(context: FeatureContext) { super(context); }

  holdLease(agentId: string) { this.leases.set(agentId, this.now() + LEASE_MS); }

  leased(agentId: string) { return (this.leases.get(agentId) ?? 0) > this.now(); }

  queueMessage(worker: AgentDTO, from: string | null, body: string): { wait: string | null } {
  const { store } = this.d;
  let wait: string | null = null;
  store.transaction(() => {
    let current = store.agent(worker.id) ?? fail(`No agent ${worker.id}`);
    if (current.status === 'ended' && READONLY_ROLES.has(current.role) && store.wasAutoEndedAfterReport(current.id)) {
      if (!(current.appSessionId || current.providerSessionId)) {
        fail(`${current.id} was auto-ended but its session is missing; spawn a fresh reader.`);
      }
      store.updateAgent(current.id, { status: 'idle' });
      store.addEvent(current.runId, current.id, 'agent_reopened', { reason: 'rework', by: from ?? 'user' });
      current = store.agent(current.id)!;
    }
    if (current.status === 'merged' || current.status === 'ended') fail(`${current.id} is ${current.status} and no longer receives messages.`);
    wait = this.slotWait(current) ?? this.pausedWait(current);
    this.resume(current);
    store.addMessage(current.runId, from, current.id, 'message', body);
  });
  return { wait };
}

  kick() { this.track(Promise.resolve().then(() => this.tick())); }

  async tick() {
  const { store } = this.d;
  this.retryStalledStops();
  // A wait whose shim stopped polling (tool call cancelled, client gone) ends in the timeline too.
  for (const leadId of [...this.waiting]) {
    if (this.leased(leadId)) continue;
    this.waiting.delete(leadId);
    const lead = store.agent(leadId);
    if (lead) store.addEvent(lead.runId, leadId, 'wait_end', { reason: 'abandoned' });
  }
  // Keep the leases of turns this process is carrying fresh; anything else past its lease is orphaned.
  const until = this.now() + DISPATCH_LEASE_MS;
  for (const ids of this.dispatches.values()) store.renewDispatch(ids, until);
  this.sweepOrphans();
  await this.checkDetached();
  this.resumeDue();
  for (const id of store.agentsWithUndelivered()) this.deliver(id);
}

  deliver(id: string) {
  const { store } = this.d;
  if (store.busy.has(id) || this.dispatches.has(id) || this.detached.has(id) || this.handingOff.has(id)) return;
  const b = this.backoff.get(id);
  if (b && b.until > this.now()) return;
  if (this.leased(id)) return; // its blocked tool call will hand these over
  const agent = store.agent(id);
  if (!agent || NO_DELIVERY.has(agent.status)) return;
  if (!this.runOpen(agent.runId)) return;
  const msgs = store.undelivered(id);
  if (!msgs.length) return;
  // Results wake the lead once, when no worker is still working. Anything needing a reaction
  // (user messages, gate decisions, failures, worker questions) goes out at once.
  if (agent.role === 'lead' && msgs.every((m) => m.kind === 'result') && this.activeWorkers(agent.runId).length) return;
  // Rework for a worker that held no slot waits for a free one.
  if (agent.role !== 'lead' && !this.holdsSlot(agent, false) && this.slotHolders(agent.runId, agent.id).length >= MAX_WORKERS) return;
  const claimed = new Set(store.claimForDispatch(msgs.map((m) => m.id), this.now() + DISPATCH_LEASE_MS));
  const batch = msgs.filter((m) => claimed.has(m.id));
  if (!batch.length) return;
  this.track(this.runTurn(agent, this.turnPrompt(agent, batch), batch.map((m) => m.id)));
}

  turnPrompt(agent: AgentDTO, batch: MessageDTO[]): string {
  const { store, prompts } = this.d;
  if (agent.role === 'lead' || batch[0].id !== store.firstMessageId(agent.id)) return formatInbox(agent.id, batch);
  const run = store.run(agent.runId)!;
  const prompt = prompts.worker(agent.role, {
    agent_id: agent.id, run_id: run.id, lead_id: run.leadAgentId, cwd: agent.cwd, task: agent.task ?? batch[0].body,
    branch_line: agent.branch ? ` (branch \`${agent.branch}\`)` : ' (shared with the lead; read-only)',
  });
  const rest = batch.slice(1);
  return rest.length ? `${prompt}\n\n---\n\n${formatInbox(agent.id, rest)}` : prompt;
}

  sweepOrphans(): { requeued: MessageDTO[]; closed: MessageDTO[] } {
  const { store } = this.d;
  const mine = new Set([...this.dispatches.values()].flat());
  const orphans = store.expiredDispatches(this.now()).filter((m) => !mine.has(m.id));
  const leads = store.leadIds();
  const requeued = orphans.filter((m) => leads.has(m.to));
  const closed = orphans.filter((m) => !leads.has(m.to));
  store.markDelivered(closed.map((m) => m.id));
  store.requeue(requeued.map((m) => m.id));
  // An ended run never delivers again: its orphans are cancelled, not queued forever.
  for (const to of new Set(requeued.filter((m) => store.run(m.runId)?.status !== 'active').map((m) => m.to))) store.cancelQueued(to);
  for (const [runId, ms] of groupBy(requeued, (m) => m.runId)) {
    store.addEvent(runId, null, 'recovered', { requeued: ms.map((m) => m.id) });
  }
  if (requeued.length || closed.length) this.log('recovered orphaned dispatches', { requeued: requeued.length, closed: closed.length });
  return { requeued, closed };
}

  activeWorkers(runId: string): AgentDTO[] {
  const { store } = this.d;
  return store.agents(runId).filter((x) => x.role !== 'lead'
    && (store.busy.has(x.id) || (!FINISHED_STATUSES.has(x.status) && x.status !== 'paused')));
}

  waitForAgents(runId: string, leadId: string, a: Record<string, unknown>): string | Omit<ToolResponse, 'ok'> {
  const { store } = this.d;
  const mode = a.mode === 'any' ? 'any' : 'all';
  const workers = store.agents(runId).filter((x) => x.role !== 'lead');
  const pendingInbox = store.undelivered(leadId);
  const newlyReported = new Set(pendingInbox.filter((m) => m.kind === 'result' && m.from).map((m) => m.from!));
  const wanted = Array.isArray(a.agents) ? a.agents.map(String).filter(Boolean) : [];
  for (const id of wanted) if (!workers.some((w) => w.id === id)) fail(`No worker "${id}" in this run.`);
  const targets = wanted.length
    ? workers.filter((w) => wanted.includes(w.id))
    : workers.filter((w) => store.busy.has(w.id) || !['merged', 'ended'].includes(w.status) || newlyReported.has(w.id));
  const ids = new Set(targets.map((t) => t.id));
  const finished = (w: AgentDTO) => !store.busy.has(w.id) && FINISHED_STATUSES.has(w.status);

  if (!this.waiting.has(leadId)) {
    this.waiting.add(leadId);
    store.addEvent(runId, leadId, 'wait_start', { mode, agents: [...ids] });
  }
  this.holdLease(leadId);

  const inbox = pendingInbox;
  const urgent = inbox.some((m) => m.kind !== 'result');
  const newResults = inbox.filter((m) => m.kind === 'result' && m.from && ids.has(m.from));
  const allDone = targets.every(finished);
  const done = a.give_up === true || !targets.length || urgent || allDone || (mode === 'any' && newResults.length > 0);

  const pausedUntil = (t: AgentDTO) => `paused until ${t.resumeAt ? formatUtc(Date.parse(t.resumeAt)) : 'its quota resets'}`;
  const status = targets.map((t) => `${t.id}: ${store.busy.has(t.id) ? 'working' : t.status === 'paused' ? pausedUntil(t) : t.status}`).join(', ');
  if (!done) {
    return { text: `Waiting (${mode}) for ${status}.`, pending: true, progress: status };
  }

  this.waiting.delete(leadId);
  this.leases.delete(leadId);
  // `agents` + `allFinished` let the tab notify "all targeted workers finished while the lead waited", once per wait.
  store.addEvent(runId, leadId, 'wait_end', {
    mode, reason: a.give_up ? 'timeout' : urgent ? 'urgent' : 'done', agents: [...ids], allFinished: targets.length > 0 && allDone,
  });
  store.markDelivered(inbox.map((m) => m.id));
  const paused = targets.filter((t) => !store.busy.has(t.id) && t.status === 'paused');
  const still = targets.filter((t) => !finished(t) && !paused.includes(t)).map((t) => t.id);
  const pausedLine = paused.length
    ? `\n\nPaused by a provider limit (they resume automatically in their own session): ${paused.map((t) => `${t.id} ${pausedUntil(t)}`).join('; ')}. `
      + 'Usually just call wait_for_agents again; handoff_agent moves one to another provider now.'
    : '';
  const tail = still.length
    ? `${pausedLine}\n\nStill working: ${still.join(', ')}. Call wait_for_agents again to keep waiting.`
    : pausedLine || '\n\nNo targeted worker is still working.';
  // Authoritative, always last: the chat card lists exactly these workers (the inbox may carry messages from others).
  const waitedOn = `\n\nWaited on: ${targets.length ? targets.map((t) => t.id).join(', ') : 'none'}.`;
  if (!targets.length && !inbox.length) return `There are no active workers to wait for.${waitedOn}`;
  if (a.give_up === true && !inbox.length) return `Stopped waiting after the time limit. Status: ${status}.${tail}${waitedOn}`;
  return `${inbox.length ? formatInbox(leadId, inbox) : 'No new messages.'}${tail}${waitedOn}`;
}

  async settle() {
  while (this.inflight.size) await Promise.allSettled([...this.inflight]);
}

  track(p: Promise<unknown>) {
  this.inflight.add(p);
  void p.finally(() => this.inflight.delete(p));
}
}


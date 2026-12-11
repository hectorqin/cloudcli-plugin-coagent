/** Message queueing, dispatch leases, inbox delivery, and wait-for-agents aggregation. */
import type { AgentDTO, MessageDTO, Provider, ToolResponse } from '../shared/protocol.js';
import { fail, formatInbox, groupBy } from './helpers.js';
import { formatUtc } from './quota.js';
import type { BaseFeatureContext } from './feature.js';
import { BACKOFF_MAX, BACKOFF_MIN, DISPATCH_LEASE_MS, FINISHED_STATUSES, LEASE_MS, MAX_WORKERS, NO_DELIVERY } from './constants.js';

export interface DeliveryContext extends BaseFeatureContext {
  tickAdhoc(): void;
  autoHandoffDue(): void;
  providerTurnCapError(runId: string, provider: Provider, except?: string): string | null;
  checkDetached(): Promise<void>;
  checkNeedsInput?(): Promise<void>;
  tickExternalOutbox?(): Promise<void>;
  holdsSlot(agent: AgentDTO, countPending?: boolean): boolean;
  pausedWait(agent: AgentDTO): string | null;
  resume(agent: AgentDTO): void;
  resumeDue(): void;
  retryStalledStops(): void;
  runOpen(runId: string): boolean;
  runTurn(agent: AgentDTO, message: string, msgIds: number[]): Promise<boolean>;
  slotHolders(runId: string, except?: string): AgentDTO[];
  slotWait(agent: AgentDTO): string | null;
}

export class DeliveryService {
  constructor(private context: DeliveryContext) { }

  holdLease(agentId: string) { this.context.runtime.leases.set(agentId, this.context.now() + LEASE_MS); }

  leased(agentId: string) { return (this.context.runtime.leases.get(agentId) ?? 0) > this.context.now(); }

  /** Validated rework is queued atomically with reopening, so auto-end can never cancel or strand it. */
  queueMessage(worker: AgentDTO, from: string | null, body: string): { wait: string | null; } {
    const { store } = this.context.deps;
    let wait: string | null = null;
    store.transaction(() => {
      let current = store.agent(worker.id) ?? fail(`No agent ${worker.id}`);
      if (current.status === 'ended' && !current.writable && store.wasAutoEndedAfterReport(current.id)) {
        if (!(current.appSessionId || current.providerSessionId)) {
          fail(`${current.id} was auto-ended but its session is missing; spawn a fresh reader.`);
        }
        store.updateAgent(current.id, { status: 'idle' });
        store.addEvent(current.runId, current.id, 'agent_reopened', { reason: 'rework', by: from ?? 'user' });
        current = store.agent(current.id)!;
      }
      if (current.status === 'merged' || current.status === 'ended') fail(`${current.id} is ${current.status} and no longer receives messages.`);
      wait = this.context.slotWait(current) ?? this.context.pausedWait(current);
      this.context.resume(current);
      store.addMessage(current.runId, from, current.id, 'message', body);
    });
    return { wait };
  }

  /** Schedules a delivery pass. Safe to call often. */
  kick() { this.track(Promise.resolve().then(() => this.tick())); }

  /** One delivery pass: push queued messages to every idle recipient. Also driven by a timer in server.ts. */
  async tick() {
    const { store } = this.context.deps;
    this.context.retryStalledStops();
    this.context.tickAdhoc();
    // A wait whose shim stopped polling (tool call cancelled, client gone) ends in the timeline too.
    for (const leadId of [...this.context.runtime.waiting]) {
      if (this.leased(leadId)) continue;
      this.context.runtime.waiting.delete(leadId);
      this.context.runtime.waitHadUnfinished.delete(leadId);
      const lead = store.agent(leadId);
      if (lead) store.addEvent(lead.runId, leadId, 'wait_end', { reason: 'abandoned' });
    }
    // Keep the leases of turns this process is carrying fresh; anything else past its lease is orphaned.
    const until = this.context.now() + DISPATCH_LEASE_MS;
    for (const ids of this.context.runtime.dispatches.values()) store.renewDispatch(ids, until);
    this.sweepOrphans();
    await this.context.checkDetached();
    this.context.autoHandoffDue();
    this.context.resumeDue();
    for (const id of store.agentsWithUndelivered()) this.deliver(id);
    // Run A2 external outbox and C6 needsInput checks after local delivery, tracked so settle() awaits them.
    if (this.context.tickExternalOutbox) {
      const p = this.context.tickExternalOutbox();
      this.track(p);
      await p;
    }
    if (this.context.checkNeedsInput && store.busy.size > 0) {
      const p = this.context.checkNeedsInput();
      this.track(p);
      await p;
    }
  }

  /** Pushes an agent's queued messages as one turn if it can take one now (queued → dispatching). */
  deliver(id: string) {
    const { store } = this.context.deps;
    if (store.busy.has(id) || this.context.runtime.dispatches.has(id) || this.context.runtime.detached.has(id) || this.context.runtime.handingOff.has(id)) return;
    const b = this.context.runtime.backoff.get(id);
    if (b && b.until > this.context.now()) return;
    if (this.leased(id)) return; // its blocked tool call will hand these over
    const agent = store.agent(id);
    if (!agent || NO_DELIVERY.has(agent.status)) return;
    if (!this.context.runOpen(agent.runId)) return;
    let msgs = store.undelivered(id);
    if (!msgs.length) return;
    if (agent.role === 'lead') {
      const eligible = msgs.filter((m) => !(m.kind === 'result' && m.deliveryPolicy === 'none'));
      const active = this.activeWorkers(agent.runId).length > 0;
      msgs = active
        ? eligible.filter((m) => m.kind !== 'result' || m.deliveryPolicy === 'each')
        : eligible;
      if (!msgs.length) return;
    }
    // A starting worker reserves its own place; an idle/reported worker waits while other turns fill its provider cap.
    if (agent.role !== 'lead' && this.context.providerTurnCapError(agent.runId, agent.provider, agent.id)) return;
    // Rework for a worker that held no slot waits for a free one.
    if (agent.role !== 'lead' && !this.context.holdsSlot(agent, false) && this.context.slotHolders(agent.runId, agent.id).length >= MAX_WORKERS) return;
    const claimed = new Set(store.claimForDispatch(msgs.map((m) => m.id), this.context.now() + DISPATCH_LEASE_MS));
    const batch = msgs.filter((m) => claimed.has(m.id));
    if (!batch.length) return;
    this.track(this.context.runTurn(agent, this.turnPrompt(agent, batch), batch.map((m) => m.id)));
  }

  /** A worker's first turn carries its task inside the rendered worker prompt; later turns are inbox batches. */
  turnPrompt(agent: AgentDTO, batch: MessageDTO[]): string {
    const { store, prompts } = this.context.deps;
    if (agent.role === 'lead' || batch[0].id !== store.firstMessageId(agent.id)) return formatInbox(agent.id, batch);
    const run = store.run(agent.runId)!;
    const prompt = prompts.worker(agent.role, {
      agent_id: agent.id, run_id: run.id, lead_id: run.leadAgentId, cwd: agent.cwd, task: agent.task ?? batch[0].body,
      branch_line: agent.branch ? ` (branch \`${agent.branch}\`)` : ' (shared with the lead; read-only)',
    });
    const rest = batch.slice(1);
    return rest.length ? `${prompt}\n\n---\n\n${formatInbox(agent.id, rest)}` : prompt;
  }

  /**
 * Messages left in `dispatching` by a process that is gone (lease expired, not carried by this process).
 * A worker's are closed, never re-sent: the turn that carried them may have acted on them, so retrying is the
 * lead's call. A lead's go back to the queue (known limitation: a lead turn cut off mid-way may repeat).
 */
  sweepOrphans(): { requeued: MessageDTO[]; closed: MessageDTO[]; } {
    const { store } = this.context.deps;
    const mine = new Set([...this.context.runtime.dispatches.values()].flat());
    const orphans = store.expiredDispatches(this.context.now()).filter((m) => !mine.has(m.id));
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
    if (requeued.length || closed.length) this.context.log('recovered orphaned dispatches', { requeued: requeued.length, closed: closed.length });
    return { requeued, closed };
  }

  /** Workers whose result is still expected soon (a paused one may take hours, so it does not hold back results). */
  activeWorkers(runId: string): AgentDTO[] {
    const { store } = this.context.deps;
    return store.agents(runId).filter((x) => x.role !== 'lead'
      && (store.busy.has(x.id) || (!FINISHED_STATUSES.has(x.status) && x.status !== 'paused')));
  }

  /**
 * One poll of wait_for_agents. The shim repeats it until `pending` is false, so the lead's tool call stays open
 * like a native subagent call. Returns at once on anything that needs the lead: a failure, a worker's question,
 * a user message or gate decision.
 */
  waitForAgents(runId: string, leadId: string, a: Record<string, unknown>): string | Omit<ToolResponse, 'ok'> {
    const { store } = this.context.deps;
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

    if (!this.context.runtime.waiting.has(leadId)) {
      this.context.runtime.waiting.add(leadId);
      const hadUnfinished = targets.some((target) => !finished(target));
      this.context.runtime.waitHadUnfinished.set(leadId, hadUnfinished);
      store.addEvent(runId, leadId, 'wait_start', { mode, agents: [...ids], hadUnfinished });
    }
    this.holdLease(leadId);

    const inbox = pendingInbox;
    const urgent = inbox.some((m) => m.kind !== 'result');
    const newResults = inbox.filter((m) => m.kind === 'result' && m.from && ids.has(m.from));
    const needsInputWorkers = targets.filter((t) => this.context.runtime.needsInput.has(t.id));
    const allDone = targets.every(finished);
    const done = a.give_up === true || !targets.length || urgent || needsInputWorkers.length > 0 || allDone || (mode === 'any' && newResults.length > 0);

    const pausedUntil = (t: AgentDTO) => `paused until ${t.resumeAt ? formatUtc(Date.parse(t.resumeAt)) : 'its quota resets'}`;
    const status = targets.map((t) => `${t.id}: ${this.context.runtime.needsInput.has(t.id) ? 'needs user input' : store.busy.has(t.id) ? 'working' : t.status === 'paused' ? pausedUntil(t) : t.status}`).join(', ');
    if (!done) {
      return { text: `Waiting (${mode}) for ${status}.`, pending: true, progress: status };
    }

    this.context.runtime.waiting.delete(leadId);
    const hadUnfinished = this.context.runtime.waitHadUnfinished.get(leadId) === true;
    this.context.runtime.waitHadUnfinished.delete(leadId);
    this.context.runtime.leases.delete(leadId);
    // `agents` + `allFinished` let the tab notify "all targeted workers finished while the lead waited", once per wait.
    store.addEvent(runId, leadId, 'wait_end', {
      mode, reason: a.give_up ? 'timeout' : urgent ? 'urgent' : needsInputWorkers.length > 0 ? 'needs_input' : 'done', agents: [...ids],
      allFinished: targets.length > 0 && hadUnfinished && allDone,
    });
    store.markDelivered(inbox.map((m) => m.id));
    const paused = targets.filter((t) => !store.busy.has(t.id) && t.status === 'paused');
    const still = targets.filter((t) => !finished(t) && !paused.includes(t)).map((t) => t.id);
    const needsInputLine = needsInputWorkers.length
      ? `\n\nWaiting for user approval in CloudCLI (needs input): ${needsInputWorkers.map((t) => `${t.id}${t.appSessionId ? ` (session ${t.appSessionId})` : ''}`).join(', ')}. `
      + 'Tell the user to approve or reject the pending permission prompt in that session, then call wait_for_agents again.'
      : '';
    const pausedLine = paused.length
      ? `\n\nPaused by a provider limit (they resume automatically in their own session): ${paused.map((t) => `${t.id} ${pausedUntil(t)}`).join('; ')}. `
      + 'Usually just call wait_for_agents again; handoff_agent moves one to another provider now.'
      : '';
    const tail = still.length
      ? `${needsInputLine}${pausedLine}\n\nStill working: ${still.join(', ')}. Call wait_for_agents again to keep waiting.`
      : `${needsInputLine}${pausedLine}` || '\n\nNo targeted worker is still working.';
    // Authoritative, always last: the chat card lists exactly these workers (the inbox may carry messages from others).
    const waitedOn = `\n\nWaited on: ${targets.length ? targets.map((t) => t.id).join(', ') : 'none'}.`;
    if (!targets.length && !inbox.length) return `There are no active workers to wait for.${waitedOn}`;
    if (a.give_up === true && !inbox.length) return `Stopped waiting after the time limit. Status: ${status}.${tail}${waitedOn}`;
    return `${inbox.length ? formatInbox(leadId, inbox) : 'No new messages.'}${tail}${waitedOn}`;
  }

  /** Waits for every pending dispatch and delivery (used by tests and shutdown). */
  async settle() {
    while (this.context.runtime.inflight.size) await Promise.allSettled([...this.context.runtime.inflight]);
  }

  track(p: Promise<unknown>) {
    this.context.runtime.inflight.add(p);
    void p.finally(() => this.context.runtime.inflight.delete(p));
  }
}

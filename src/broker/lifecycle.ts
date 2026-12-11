/** Worker lifecycle: capacity, pause/resume, handoff, ending, cleanup, and run shutdown. */
import fs from 'node:fs';
import path from 'node:path';
import type { AgentDTO, Provider, ToolRequest, WorkerConfig } from '../shared/protocol.js';
import type { WorkingTreeSnapshot } from './git.js';
import { SUPPORTED_PROVIDERS } from '../shared/protocol.js';
import { clipLine, fail, firstLine, handoverTask, hex, resumeText, str } from './helpers.js';
import { packHandoffHistory } from './handoff-pack.js';
import { budgetState, DEFAULT_QUOTA_BACKOFF_MINUTES, formatUtc, MAX_PAUSE_MS, reliableTokenTotal, type QuotaHit } from './quota.js';
import type { BaseFeatureContext } from './feature.js';
import { ENDING_RETRY_MS, GONE, MAX_WORKERS, RESUMABLE, type FailedWorktree } from './constants.js';
import { markProviderWarning } from './provider-policy.js';

export interface LifecycleContext extends BaseFeatureContext {
  deliver(agentId: string): void;
  failActiveReviewer(reviewerId: string, reason: string): boolean;
  kick(): void;
  queueMessage(worker: AgentDTO, from: string | null, body: string): { wait: string | null; };
  quotaBackoffMinutes(): number;
  providerCapError(runId: string, provider: Provider): string | null;
  consumeBudgetSpawnAuthorization(runId: string): void;
  track(promise: Promise<unknown>): void;
  withLeadRepo<T>(lead: AgentDTO, fn: () => Promise<T>): Promise<T>;
}

export class LifecycleService {
  constructor(private context: LifecycleContext) { }

  tickAdhoc(idleMinutes: number) {
    const { store } = this.context.deps;
    const now = this.context.now();
    for (const run of store.runs().filter((candidate) => candidate.status === 'active' && candidate.kind === 'adhoc')) {
      const lead = store.agent(run.leadAgentId);
      const workers = store.agents(run.id).filter((agent) => agent.role !== 'lead');
      const blocked = run.upgradeStatus !== 'none'
        || workers.some((worker) => this.holdsSlot(worker) || this.workerInFlight(worker.id)
          || ['starting', 'running', 'idle', 'paused', 'error', 'interrupted'].includes(worker.status))
        || workers.some((worker) => worker.writable && worker.status !== 'ended' && worker.status !== 'merged' && !!worker.worktreePath)
        || store.runHasPendingMessages(run.id)
        || store.runHasOpenDelegations(run.id)
        || store.gates(run.id).some((gate) => gate.status === 'pending')
        || store.reviews(run.id).some((review) => review.status === 'pending' || review.status === 'running')
        || !lead || store.busy.has(lead.id) || this.context.runtime.waiting.has(lead.id)
        || (this.context.runtime.leases.get(lead.id) ?? 0) > now;
      if (blocked) {
        if (run.adhocIdleSince != null) store.setAdhocIdleSince(run.id, null);
        continue;
      }
      if (run.adhocIdleSince == null) { store.setAdhocIdleSince(run.id, now); continue; }
      if (now - run.adhocIdleSince < idleMinutes * 60_000 || run.ending) continue;
      store.markEnding(run.id);
      this.context.track(this.endRun(run.id, false, 'adhoc_idle'));
    }
  }

  userMessage(agentId: string, body: string) {
    const { store } = this.context.deps;
    const cleanBody = str(body, 'body');
    const a = store.agent(agentId) ?? fail(`No agent ${agentId}`);
    if (!this.runOpen(a.runId)) fail('This run has ended.', 409);
    const { wait } = this.context.queueMessage(a, null, cleanBody);
    this.context.kick();
    return wait;
  }

  /** Includes turns owned by this process and turns found running after recovery. */
  workerInFlight(agentId: string): boolean {
    return this.context.deps.store.busy.has(agentId) || this.context.runtime.dispatches.has(agentId) || this.context.runtime.detached.has(agentId);
  }

  /**
 * Whether a worker takes one of the MAX_WORKERS slots: it is working (or its turn outlived a restart), it is
 * interrupted or paused (it will continue), it has work queued or in flight, or it is a writer whose unmerged worktree could still be merged.
 * Finished read-only workers without pending messages, and ended/merged workers, hold none.
 */
  holdsSlot(a: AgentDTO, countPending = true): boolean {
    if (a.role === 'lead' || GONE.has(a.status)) return false;
    if (a.busy || this.context.runtime.detached.has(a.id) || ['starting', 'running', 'interrupted', 'paused'].includes(a.status)) return true;
    if (a.branch && a.worktreePath) return true;
    return countPending && this.context.deps.store.pendingCount(a.id) > 0;
  }

  slotHolders(runId: string, except?: string): AgentDTO[] {
    return this.context.deps.store.agents(runId).filter((x) => x.id !== except && this.holdsSlot(x));
  }

  /** Rework for a worker that holds no slot needs a free one; null when it can be delivered as usual. */
  slotWait(a: AgentDTO): string | null {
    if (a.role === 'lead' || this.holdsSlot(a, false)) return null;
    const used = this.slotHolders(a.runId, a.id);
    if (used.length < MAX_WORKERS) return null;
    return `All ${MAX_WORKERS} worker slots are in use (${used.map((x) => x.id).join(', ')}), so ${a.id} only starts on it `
      + 'once one frees up (merge or end_agent a worker). The message stays queued until then.';
  }

  /** A message to an interrupted worker is the decision to continue it in its session. */
  resume(a: AgentDTO) {
    if (a.status !== 'interrupted') return;
    this.context.deps.store.updateAgent(a.id, { status: 'idle' });
    this.context.deps.store.addEvent(a.runId, a.id, 'recovered', { status: 'resumed' });
  }

  /** A message to a paused worker waits for its resume. null when it is not paused. */
  pausedWait(a: AgentDTO): string | null {
    if (a.status !== 'paused') return null;
    return `${a.id} is paused by a provider ${a.pauseReason ?? 'limit'} until ${a.resumeAt ? formatUtc(Date.parse(a.resumeAt)) : 'its quota resets'}; `
      + 'the message is delivered when it resumes in its session.';
  }

  /**
 * A worker's turn failed on a provider usage/rate limit: pause it until the quota resets (or the configured backoff)
 * instead of marking it failed. `nudge`: CloudCLI had accepted the turn, so the resume must tell it that the turn was
 * cut off. Messages carried by a turn that was never accepted are back in the queue and are simply delivered then.
 */
  pause(agent: AgentDTO, hit: QuotaHit, error: string, nudge: boolean) {
    const { store } = this.context.deps;
    // Defense in depth: only a finite reset within MAX_PAUSE_MS is used; anything else gets the configured backoff.
    const usable = hit.resetAt !== null && Number.isFinite(hit.resetAt) && hit.resetAt > this.context.now() && hit.resetAt - this.context.now() <= MAX_PAUSE_MS;
    const guessed = !usable;
    const at = usable ? hit.resetAt! : this.context.now() + this.context.quotaBackoffMinutes() * 60_000;
    const resumeAt = new Date(at).toISOString();
    const lead = store.run(agent.runId)!.leadAgentId;
    store.transaction(() => {
      store.pauseAgent(agent.id, resumeAt, hit.reason, nudge, error);
      store.addEvent(agent.runId, agent.id, 'paused', { reason: hit.reason, resumeAt, guessed, error });
      store.addMessage(agent.runId, null, lead, 'system',
        `${agent.id} paused (${hit.reason}), auto-resume at ${formatUtc(at)}${guessed
          ? ` (the error gives no reset time, so the broker retries after ${this.context.quotaBackoffMinutes()} min)` : ''}.\n`
        + `Provider error: ${error}\n`
        + `It keeps its worker slot and resumes in its own session; messages to it are delivered then. Usually just `
        + `call wait_for_agents again. To continue now on another provider, call handoff_agent; or end_agent it.`);
    });
    this.context.runtime.backoff.delete(agent.id);
    this.context.log('worker paused', { runId: agent.runId, agentId: agent.id, reason: hit.reason, resumeAt });
  }

  /**
 * Continues a paused, failed or interrupted worker in its own session (tick() for a due pause, or the user's Resume
 * button). It goes idle and, when it was cut off mid-turn, gets one resume message. That message is an ordinary
 * delivery: never repeated, and if this turn hits the limit again the worker is paused again with a fresh time.
 */
  resumeWorker(agentId: string, by: 'auto' | 'user'): string {
    const { store } = this.context.deps;
    const a = store.agent(agentId) ?? fail(`No agent ${agentId}`, 404);
    if (!this.runOpen(a.runId)) fail('This run has ended.', 409);
    if (a.role === 'lead') fail('The lead cannot be resumed this way.', 400);
    if (!RESUMABLE.has(a.status)) fail(`${a.id} is ${a.status}; only paused, failed or interrupted workers can be resumed.`, 409);
    if (this.workerInFlight(a.id) || this.context.runtime.handingOff.has(a.id)) fail(`${a.id} is busy; try again when its turn is over.`, 409);
    const reason = a.status === 'paused' ? a.pauseReason ?? 'provider limit'
      : a.status === 'interrupted' ? 'interrupted' : `error: ${clipLine(a.lastError ?? 'unknown error', 200)}`;
    const nudge = a.status !== 'paused' || store.pauseNudge(a.id);
    store.transaction(() => {
      store.clearPause(a.id, 'idle');
      if (nudge) store.addMessage(a.runId, null, a.id, 'system', resumeText(a, reason));
      store.addEvent(a.runId, a.id, 'resumed', { by, from: a.status, reason, nudge });
    });
    this.context.runtime.autoHandoffFailures.delete(a.id);
    this.context.runtime.backoff.delete(a.id);
    this.context.deliver(a.id);
    return `Resumed ${a.id} in its own session${nudge ? '' : ' (its queued messages are delivered now)'}.`;
  }

  /** The user cancelled a paused worker's auto-resume: it becomes interrupted and the lead decides. */
  cancelAutoResume(agentId: string): string {
    const { store } = this.context.deps;
    const a = store.agent(agentId) ?? fail(`No agent ${agentId}`, 404);
    if (!this.runOpen(a.runId)) fail('This run has ended.', 409);
    if (a.status !== 'paused') fail(`${a.id} is ${a.status}, not paused.`, 409);
    const lead = store.run(a.runId)!.leadAgentId;
    store.transaction(() => {
      store.clearPause(a.id, 'interrupted');
      store.addEvent(a.runId, a.id, 'resume_cancelled', { by: 'user', reason: a.pauseReason });
      store.addMessage(a.runId, null, lead, 'system',
        `The user cancelled the auto-resume of ${a.id} (paused by a provider ${a.pauseReason ?? 'limit'}). It is now `
        + 'interrupted and waits for you: send_message it to continue in its session, handoff_agent it to another '
        + 'provider, or end_agent it.');
    });
    this.context.runtime.autoHandoffFailures.delete(a.id);
    this.context.kick();
    return `Cancelled the auto-resume of ${a.id}; the lead was told.`;
  }

  /** tick(): resumes every paused worker whose time has come (never in a run that is ending or ended). */
  resumeDue() {
    for (const { id, runId } of this.context.deps.store.pausedDue(new Date(this.context.now()))) {
      if (!this.runOpen(runId) || this.workerInFlight(id) || this.context.runtime.handingOff.has(id)) continue;
      try { this.resumeWorker(id, 'auto'); } catch (e) { this.context.log('auto-resume failed', { runId, agentId: id, error: e }); }
    }
  }

  /** Tick-time cross-provider escape hatch for long usage-limit pauses. The persisted handoff path owns recovery. */
  autoHandoffDue() {
    const { store } = this.context.deps;
    for (const { id, runId } of store.autoHandoffDue(new Date(this.context.now()))) {
      const worker = store.agent(id);
      const run = store.run(runId);
      if (!worker || !run || this.workerInFlight(id) || this.context.runtime.handingOff.has(id)) continue;
      const failure = this.context.runtime.autoHandoffFailures.get(id);
      if (failure && failure.pausedAt !== (worker.pausedAt ?? null)) this.context.runtime.autoHandoffFailures.delete(id);
      else if (failure && failure.until > this.context.now()) continue;
      if (store.pendingGate(runId, 'merge', id)) continue;
      const provider = SUPPORTED_PROVIDERS.find((candidate) => candidate !== worker.provider
        && !store.agents(runId).some((a) => a.provider === candidate && a.status === 'paused')
        && this.context.providerCapError(runId, candidate) === null);
      if (!provider) continue;
      // Timer work never opens or consumes a user's one-shot budget approval. A manual handoff can open that gate.
      if (budgetState(reliableTokenTotal(run.usage), run.budgetTokens ?? null) === 'exceeded') continue;
      const lead = store.agent(run.leadAgentId)!;
      this.context.runtime.autoHandoffFailures.set(id, { pausedAt: worker.pausedAt ?? null, until: Infinity, notified: failure?.notified ?? false });
      this.context.track(this.handoffAgent(runId, lead, id, provider, null, true).then(() => {
        this.context.runtime.autoHandoffFailures.delete(id);
      }).catch((error) => {
        const previous = this.context.runtime.autoHandoffFailures.get(id);
        const notified = previous?.notified ?? false;
        this.context.runtime.autoHandoffFailures.set(id, {
          pausedAt: worker.pausedAt ?? null, until: this.context.now() + 30 * 60_000, notified: true,
        });
        if (!notified) {
          store.addMessage(runId, null, run.leadAgentId, 'system',
            `auto-handoff of ${id} failed: ${firstLine(error)}; still waiting for resume`);
          this.context.kick();
        }
        this.context.log('auto-handoff failed', { runId, agentId: id, provider, error });
      }));
    }
  }

  /**
   * Quietly aborts a worker's currently running turn via CloudCLI C3 `POST /api/agent/sessions/:id/abort`.
   * Never calls abort on paused workers (they have no active turn).
   */
  async abortAgent(agentId: string, by: string | null): Promise<{ aborted: boolean; wasProcessing: boolean; text: string }> {
    const { store, cloudcli } = this.context.deps;
    const w = store.agent(agentId) ?? fail(`No agent ${agentId}`, 404);
    const run = store.run(w.runId)!;
    if (!this.runOpen(run.id)) fail('This run has ended.', 409);
    if (w.id === run.leadAgentId) fail('The lead turn cannot be aborted through this endpoint.', 400);
    if (w.status === 'paused') fail(`${w.id} is paused (no turn in flight); use Cancel auto-resume or end_agent instead.`, 409);
    const sid = w.appSessionId ?? w.providerSessionId;
    if (!sid) return { aborted: false, wasProcessing: false, text: `${w.id} has no CloudCLI session yet.` };
    const caps = await cloudcli.capabilities();
    if (caps.sessionAbort !== true || !cloudcli.abortSession) {
      return fail('This CloudCLI host does not support session abort (requires CloudCLI fork with C3 sessionAbort capability).', 501);
    }
    this.context.runtime.quietAborting.add(w.id);
    const res = await cloudcli.abortSession(sid);
    if (!res) {
      this.context.runtime.quietAborting.delete(w.id);
      return fail(`Could not abort ${w.id}'s session in CloudCLI.`, 502);
    }
    if (!res.wasProcessing) this.context.runtime.quietAborting.delete(w.id);
    store.addEvent(run.id, w.id, 'turn_aborted', { by: by ?? 'user', aborted: res.aborted, wasProcessing: res.wasProcessing });
    return {
      ...res,
      text: res.wasProcessing ? `Aborted ${w.id}'s running turn.` : `${w.id} had no active turn in CloudCLI.`,
    };
  }

  /**
 * Ends one worker (lead tool `end_agent`, or the user from the tab): it stops receiving messages and frees its
 * slot. Its worktree is only deleted when asked; its branch is always kept. `by` null = the user.
 * When `abort` is true and the worker is mid-turn on a host supporting `sessionAbort`, quietly aborts the turn first.
 */
  async endAgent(agentId: string, removeWorktree: boolean, by: string | null, abort = false): Promise<string> {
    const { store, cloudcli } = this.context.deps;
    const check = (allowBusy = false) => {
      const w = store.agent(agentId) ?? fail(`No agent ${agentId}`);
      const run = store.run(w.runId)!;
      if (!this.runOpen(run.id)) fail('This run has ended.');
      if (w.id === run.leadAgentId) fail('The lead cannot be ended this way; end the run instead.');
      if (GONE.has(w.status)) fail(`${w.id} is already ${w.status}.`);
      if (!allowBusy && store.busy.has(w.id)) fail(`${w.id} is in the middle of a turn; wait for it to finish, then end it.`);
      if (this.context.runtime.handingOff.has(w.id)) fail(`${w.id} is being handed off right now.`);
      return { w, run };
    };
    let abortedTurn = false;
    const initial = check(abort);
    if (store.busy.has(initial.w.id) && abort && initial.w.status !== 'paused') {
      const sid = initial.w.appSessionId ?? initial.w.providerSessionId;
      const caps = await cloudcli.capabilities();
      if (sid && caps.sessionAbort === true && cloudcli.abortSession) {
        this.context.runtime.quietAborting.add(initial.w.id);
        const res = await cloudcli.abortSession(sid);
        if (res?.wasProcessing) {
          abortedTurn = true;
          store.addEvent(initial.run.id, initial.w.id, 'turn_aborted', { by: by ?? 'user', reason: 'end_agent', aborted: res.aborted });
          const deadline = Date.now() + 5_000;
          while (store.busy.has(initial.w.id) && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 25));
          }
        } else {
          this.context.runtime.quietAborting.delete(initial.w.id);
        }
      }
    }
    const first = check(false);
    if (removeWorktree && first.w.worktreePath) {
      // Never delete a worktree a session may still be writing to (e.g. a turn that outlived a broker restart).
      // Asked outside the repository lock: a slow CloudCLI must not hold up merges.
      const processing = await this.processing(first.w);
      if (processing !== false) {
        fail(`Cannot delete the worktree of ${first.w.id}: ${processing ? 'its session is still running a turn in CloudCLI'
          : 'CloudCLI cannot confirm that its session is idle'}. End it without remove_worktree, or retry later.`);
      }
    }
    const lead = store.agent(first.run.leadAgentId)!;
    // Serialized with merge approval and request_merge on this repository, and re-checked under the lock.
    return this.context.withLeadRepo(lead, async () => {
      const { w, run } = check();
      // Stop barrier: from here on (no await until it is persisted) nothing can start a new turn for it.
      let cancelled = 0;
      store.transaction(() => {
        const gate = store.pendingGate(run.id, 'merge', w.id);
        if (gate && store.decideGate(gate.id, 'rejected', `${w.id} was ended`)) {
          store.addEvent(run.id, by, 'gate_decided', { gate: gate.id, kind: 'merge', subject: w.id, status: 'rejected', comment: 'worker ended' });
        }
        store.clearPause(w.id, 'ended'); // also cancels a pending auto-resume
        this.context.failActiveReviewer(w.id, `${w.id} was ended`);
        cancelled = store.cancelQueued(w.id);
        store.addEvent(run.id, w.id, 'agent_ended', {
          by: by ?? 'user', removeWorktree, cancelled, ...(w.status === 'paused' ? { cancelledResume: true } : {}),
        });
        if (by === null) {
          store.addMessage(run.id, null, run.leadAgentId, 'system',
            `The user ended ${w.id}. It no longer receives messages and no longer counts as a worker.`);
        }
      });
      this.context.runtime.autoHandoffFailures.delete(w.id);
      this.context.runtime.detached.delete(w.id);
      if (by === null) this.context.kick();
      const cleanup = removeWorktree && w.worktreePath ? await this.removeAgentWorktree(w, lead)
        : w.worktreePath ? ` Its worktree ${w.worktreePath} and branch ${w.branch} are kept (not merged).` : '';
      const dropped = cancelled ? ` ${cancelled} undelivered message(s) to it were cancelled.` : '';
      return `${abortedTurn ? 'Aborted active turn and ended' : 'Ended'} ${w.id}; its worker slot is free.${dropped}${cleanup}`;
    });
  }

  /**
 * Lead tool `handoff_agent`: moves a stopped worker's job to a new worker of the same role on `provider`, automating
 * what a lead would otherwise do by hand (end the old worker, spawn a new one, carry over its branch and changes).
 *  - Refused while the worker runs a turn (here, or per CloudCLI's session status).
 *  - Writers: under the repository lock, the old worktree's full content (commits, uncommitted and untracked files)
 *    is captured without modifying it; the new worktree starts at the old HEAD and gets the uncommitted content,
 *    verified to be the identical tree. Any failure leaves everything as it was.
 *  - Read-only roles just start on `provider` in the lead's directory.
 * Then, in one transaction: the old worker ends (worktree and branch kept, slot freed, queued messages cancelled,
 * pending merge gate rejected) and the new one is created with a hand-over task. Event `handoff` {from, to, provider}.
 */
  async handoffAgent(runId: string, lead: AgentDTO, wid: string, provider: Provider, note: string | null,
    automatic = false, config: WorkerConfig = {}): Promise<string> {
    const { store, git } = this.context.deps;
    if (!SUPPORTED_PROVIDERS.includes(provider)) fail(`Unsupported provider "${provider}". Use one of: ${SUPPORTED_PROVIDERS.join(', ')}.`);
    const capped = this.context.providerCapError(runId, provider);
    if (capped) fail(capped, 409);
    const check = (mine = false) => {
      const w = store.agent(wid);
      if (!w || w.runId !== runId) return fail(`No worker "${wid}" in this run.`);
      if (w.id === lead.id) fail('The lead cannot be handed off.');
      if (!this.runOpen(runId)) fail('This run has ended.');
      if (GONE.has(w.status)) fail(`${wid} is ${w.status}; there is nothing to hand off.`);
      if (this.workerInFlight(wid) || w.status === 'running') {
        fail(`${wid} is in the middle of a turn; wait for it to finish (or fail or pause), then hand it off.`);
      }
      if (!mine && this.context.runtime.handingOff.has(wid)) fail(`${wid} is already being handed off.`);
      if (w.writable && (!w.branch || !w.worktreePath)) fail(`${wid} has no worktree to hand off.`);
      return w;
    };
    check();
    // CloudCLI may still run a turn this process does not know about (e.g. started from its own tab). The same policy
    // as deleting a worktree: only a session CloudCLI confirms idle, or one that never ran, may be handed off, because
    // a running session could keep writing the old worktree after the snapshot.
    const idleOrWhy = async (w: AgentDTO): Promise<string | null> => {
      const processing = await this.processing(w);
      if (processing === false) return null;
      return processing
        ? `${wid}'s session is still running a turn in CloudCLI; wait until it is idle, then hand it off.`
        : `CloudCLI cannot confirm that ${wid}'s session is idle (this host has no session-status endpoint, or the query `
        + 'failed), and a running session could keep writing its worktree after the copy. Install the CoAgent CloudCLI '
        + 'fork (it adds session status), or retry once CloudCLI answers; to continue without a handoff, send_message '
        + `${wid} or end_agent it and spawn_agent a replacement yourself.`;
    };
    const busy = await idleOrWhy(check());
    if (busy) fail(busy);
    const old = check(); // re-checked after the await; from here until the end no turn can start for it
    this.context.runtime.handingOff.add(wid);
    let out: { id: string; cwd: string; branch: string | null; snap: WorkingTreeSnapshot | null; gate: number | null;
      carriedMessages: number; providerWarning: string | null; };
    try {
      out = await this.context.withLeadRepo(lead, async () => {
        check(true);
        const id = this.uniqueId(old.role, (x) => !!store.agent(x));
        let snap: WorkingTreeSnapshot | null = null;
        let worktreePath: string | null = null;
        let branch: string | null = null;
        const operationId = `handoff:${id}`;
        if (old.writable) {
          try { snap = await git.snapshotWorkingTree(old.worktreePath!); } catch (e) {
            fail(`Handoff refused: cannot capture the worktree of ${wid} (${old.worktreePath}): ${firstLine(e)}. Nothing was changed.`);
          }
          let operationCreated = false;
          try {
            store.assertOwner();
            const planned = await git.worktreePlan(lead.cwd, runId, id);
            store.addOperation(operationId, 'spawn_worktree', { agentId: id, repo: planned.repo,
              worktreePath: planned.worktreePath, branch: planned.branch });
            ({ worktreePath, branch } = await git.createWorktree(lead.cwd, runId, id, snap!.head));
            operationCreated = true;
          } catch (e) {
            if (!operationCreated) store.completeOperation(operationId);
            fail(`Could not create a worktree for the new ${old.role}: ${firstLine(e)}. Nothing was changed.`);
          }
          try { store.setOperationState(operationId, 'created'); } catch (error) {
            try { await git.discardWorktree(lead.cwd, worktreePath!, branch!); store.completeOperation(operationId); } catch { /* keep pending */ }
            fail(`Handoff aborted: could not persist the new worktree (${firstLine(error)}). Nothing was changed.`);
          }
          try { await git.restoreWorkingTree(worktreePath!, snap!); } catch (e) {
            await git.discardWorktree(lead.cwd, worktreePath!, branch!);
            store.completeOperation(operationId);
            fail(`Handoff aborted: carrying over the uncommitted changes of ${wid} failed (${firstLine(e)}). `
              + `Nothing was changed; ${wid} and its worktree ${old.worktreePath} are untouched.`);
          }
        }
        // Asked again now that the copy exists: a turn started meanwhile (outside this broker) may have written after
        // the snapshot. Bounded by the session-status timeout, so the repository lock is not held for long.
        const late = await idleOrWhy(old);
        if (late) {
          if (worktreePath) { await git.discardWorktree(lead.cwd, worktreePath, branch!); store.completeOperation(operationId); }
          fail(`Handoff aborted, nothing was changed: ${late}`);
        }
        const cwd = worktreePath ?? lead.cwd;
        // C5b: best-effort deterministic 16 KiB prior-session transcript excerpt; unconditional fallback to C5a on failure.
        let historyBlock: string | null = null;
        const oldSid = old.appSessionId ?? old.providerSessionId;
        if (oldSid && this.context.deps.cloudcli.sessionMessages) {
          try {
            const page = await this.context.deps.cloudcli.sessionMessages(oldSid, { limit: 200, offset: 0, includeToolSummary: true });
            if (page?.messages.length) historyBlock = packHandoffHistory(page.messages);
          } catch {
            historyBlock = null;
          }
        }
        try {
          const result = store.transaction(() => {
            const cur = check(true);
            const undelivered = store.undelivered(cur.id);
            const pending = store.pendingGate(runId, 'merge', cur.id);
            const gate = pending && store.decideGate(pending.id, 'rejected', `${cur.id} was handed off to ${id}`) ? pending.id : null;
            if (gate !== null) {
              store.addEvent(runId, lead.id, 'gate_decided', { gate, kind: 'merge', subject: cur.id, status: 'rejected', comment: `handed off to ${id}` });
            }
            store.clearPause(cur.id, 'ended');
            const reviewerReview = store.reviewForReviewer(cur.id);
            if (reviewerReview) this.context.failActiveReviewer(cur.id, `${cur.id} was handed off`);
            const subjectReview = store.latestReview(runId, cur.id);
            if (subjectReview && (subjectReview.status === 'pending' || subjectReview.status === 'running')) {
              store.addMessage(runId, null, lead.id, 'system',
                `${cur.id} was handed off while review round ${subjectReview.round} is still ${subjectReview.status}. `
                + `Carry any findings forward to ${id}, then request a fresh review of the new worker HEAD.`);
            }
            const cancelled = store.cancelQueued(cur.id);
            store.addEvent(runId, cur.id, 'agent_ended', { by: lead.id, removeWorktree: false, cancelled, handoff: id });
            const used = this.slotHolders(runId);
            if (used.length >= MAX_WORKERS) {
              fail(`Worker limit reached (${MAX_WORKERS} in use: ${used.map((x) => `${x.id} ${x.status}`).join(', ')}). `
                + 'Merge or end_agent a worker first. Nothing was changed.');
            }
            const cappedNow = this.context.providerCapError(runId, provider);
            if (cappedNow) fail(`${cappedNow} Nothing was changed.`, 409);
            const task = handoverTask(cur, { activity: store.activity.get(cur.id) ?? [], undelivered, note, snap, branch, historyBlock });
            const latestRun = store.run(runId)!;
            if (automatic && budgetState(reliableTokenTotal(latestRun.usage), latestRun.budgetTokens ?? null) === 'exceeded') {
              fail('over budget; waiting for manual handoff', 409);
            }
            if (!automatic) this.context.consumeBudgetSpawnAuthorization(runId);
            store.createAgent({ id, runId, role: cur.role, provider, cwd, branch, worktreePath, status: 'starting', task, ...config });
            store.addEvent(runId, id, 'spawned', { by: lead.id, role: cur.role, provider, branch, handoffFrom: cur.id });
            const providerWarning = markProviderWarning(store, runId, id, provider);
            store.addEvent(runId, cur.id, 'handoff', { from: cur.id, to: id, provider, carried: snap?.changed.length ?? 0 });
            store.addMessage(runId, lead.id, id, 'message', task);
            return { id, cwd, branch, snap, gate, carriedMessages: undelivered.length, providerWarning };
          });
          if (worktreePath) store.completeOperation(operationId);
          return result;
        } catch (e) {
          if (worktreePath) {
            await git.discardWorktree(lead.cwd, worktreePath, branch!);
            store.completeOperation(operationId);
          }
          throw e;
        }
      });
    } finally {
      this.context.runtime.handingOff.delete(wid);
    }
    this.context.runtime.detached.delete(wid);
    this.context.runtime.backoff.delete(wid);
    this.context.runtime.autoHandoffFailures.delete(wid);
    this.context.deliver(out.id);
    this.context.kick();
    const { id, cwd, branch, snap, gate, carriedMessages, providerWarning } = out;
    const carried = snap
      ? ` Its worktree starts at ${wid}'s HEAD ${snap.head.slice(0, 10)}${snap.changed.length
        ? `, with its ${snap.changed.length} uncommitted path(s) carried over (verified identical)` : ' (it had no uncommitted changes)'}.`
      : '';
    if (automatic) store.addMessage(runId, null, lead.id, 'system', `auto-handed off ${wid} → ${id}`);
    return `${automatic ? 'Auto-h' : 'H'}anded ${wid} off to ${id} (role ${old.role}, provider ${provider}) in ${cwd}${branch ? ` on branch ${branch}` : ''}.${carried} `
      + `${wid} is ended and frees its slot${old.worktreePath ? `; its worktree ${old.worktreePath} and branch ${old.branch} are kept` : ''}.`
      + `${gate !== null ? ` Its pending merge request (gate #${gate}) was rejected; request_merge ${id} when it reports.` : ''}`
      + `${carriedMessages ? ` ${carriedMessages} undelivered message(s) to ${wid} were included in the hand-over.` : ''}`
      + ` Call wait_for_agents.${providerWarning ? `\n\n${providerWarning}` : ''}`;
  }

  /** endAgent's worktree removal (caller holds the lead repository lock). Returns the sentence for the reply. */
  async removeAgentWorktree(w: AgentDTO, lead: AgentDTO): Promise<string> {
    if (this.workerInFlight(w.id)) return ` Its worktree ${w.worktreePath} was kept: ${w.id} is still running.`;
    try {
      if (!w.branch) throw new Error(`${w.worktreePath} has no recorded branch; it was left in place`);
      this.context.deps.store.assertOwner();
      await this.context.deps.git.removeOwnedWorktree(lead.cwd, w.worktreePath!, w.branch);
      this.context.deps.store.updateAgent(w.id, { worktreePath: null });
      return ` Deleted its worktree; branch ${w.branch} is kept.`;
    } catch (e) {
      this.context.log('worktree remove failed', { runId: w.runId, agentId: w.id, error: e });
      return ` It is ended, but deleting its worktree ${w.worktreePath} failed: ${(e as Error).message.split('\n')[0]}.`;
    }
  }

  /** Whether the agent's CloudCLI session is running a turn. false also when it never had a session or a turn. */
  async processing(a: AgentDTO): Promise<boolean | null> {
    const sid = a.appSessionId ?? a.providerSessionId;
    if (!sid) return this.context.deps.store.everDispatched(a.id) ? null : false;
    return (await this.context.deps.cloudcli.sessionStatus(sid)).processing;
  }

  uniqueId(prefix: string, taken: (id: string) => boolean): string {
    for (let i = 0;i < 20;i++) {
      const id = `${prefix}-${hex(3)}`;
      if (!taken(id)) return id;
    }
    return fail(`could not allocate a unique id for ${prefix}`);
  }

  /**
 * Ends a run (the user, from the tab):
 *  1. the stop intent is persisted (runs.ending_at) at once: from then on nothing starts a turn or a spawn in it,
 *     even across a broker restart (recover() completes the stop);
 *  2. under the lead repository's lock, so it never interleaves with a merge, the synchronous stop barrier:
 *     pending gates expire, queued messages are cancelled, the run and its agents end;
 *  3. with `removeWorktrees`, each worktree is deleted only if its agent is provably not running a turn (CloudCLI is
 *     asked outside the lock) and, re-checked under the lock, the path is still that agent's worktree of the lead
 *     repository. Anything else is kept and returned. Calling endRun again on an ended run retries this step.
 */
  async endRun(runId: string, removeWorktrees: boolean, reason?: string): Promise<{ failedWorktrees: FailedWorktree[]; }> {
    const { store } = this.context.deps;
    const run = store.run(runId) ?? fail(`No run ${runId}`);
    const lead = store.agent(run.leadAgentId)!;
    this.context.runtime.endRunsInProgress.set(run.id, (this.context.runtime.endRunsInProgress.get(run.id) ?? 0) + 1);
    try {
      store.markEnding(run.id);
      const busyWorkers = store.agents(run.id).filter((a) => a.id !== run.leadAgentId && store.busy.has(a.id) && a.status !== 'paused');
      if (busyWorkers.length && this.context.deps.cloudcli.abortSession) {
        const caps = await this.context.deps.cloudcli.capabilities().catch(() => null);
        if (caps?.sessionAbort === true) {
          await Promise.allSettled(busyWorkers.map(async (w) => {
            const sid = w.appSessionId ?? w.providerSessionId;
            if (!sid) return;
            this.context.runtime.quietAborting.add(w.id);
            const res = await this.context.deps.cloudcli.abortSession!(sid).catch(() => null);
            if (!res?.wasProcessing) this.context.runtime.quietAborting.delete(w.id);
          }));
        }
      }
      const stopped = await this.context.withLeadRepo(lead, async () => this.stopRun(run.id));
      const failedWorktrees = removeWorktrees ? await this.removeRunWorktrees(run.id, lead) : [];
      if (stopped || !store.hasEvent(run.id, 'run_ended')) {
        store.addEvent(run.id, null, 'run_ended', failedWorktrees.length
          ? { removeWorktrees, failedWorktrees, ...(reason ? { reason } : {}) }
          : { removeWorktrees, ...(reason ? { reason } : {}) });
      }
      if (failedWorktrees.length) this.context.log('run worktrees kept', { runId: run.id, failedWorktrees });
      return { failedWorktrees };
    } finally {
      const left = (this.context.runtime.endRunsInProgress.get(run.id) ?? 1) - 1;
      if (left > 0) this.context.runtime.endRunsInProgress.set(run.id, left); else this.context.runtime.endRunsInProgress.delete(run.id);
    }
  }

  /** Atomically closes one phase and opens the next while preserving explicitly eligible worker identities. */
  async newPhase(runId: string, lead: AgentDTO, carryIds: string[], finalizeOld: () => void,
    initialize: (newRunId: string, newLeadId: string) => void) {
    const { store } = this.context.deps;
    return this.context.withLeadRepo(lead, async () => {
      const run = store.run(runId) ?? fail(`No run ${runId}`);
      if (!this.runOpen(run.id) || run.leadAgentId !== lead.id) fail('Only the lead may continue an active run into a new phase.', 409);
      const workers = store.agents(run.id).filter((agent) => agent.id !== lead.id);
      const carry = [...new Set(carryIds)];
      for (const id of carry) {
        const worker = workers.find((item) => item.id === id) ?? fail(`No worker "${id}" in this run.`);
        const eligible = !GONE.has(worker.status) && (worker.status === 'paused' || (!!worker.branch && !!worker.worktreePath));
        if (!eligible) fail(`${id} cannot be carried: only paused workers and unmerged writers with worktrees are eligible.`);
        if (this.workerInFlight(id) && worker.status !== 'paused') fail(`${id} is still running and cannot be carried.`, 409);
      }
      store.assertOwner();
      const newRunId = this.uniqueId('r', (id) => !!store.run(id));
      const newLeadId = this.uniqueId('lead', (id) => !!store.agent(id));
      const ended = workers.filter((worker) => !carry.includes(worker.id)).map((worker) => worker.id);
      const pendingGates = store.gates(run.id).filter((item) => item.status === 'pending');
      const activeReviews = store.reviews(run.id).filter((item) => item.status === 'pending' || item.status === 'running');
      const wasWaiting = this.context.runtime.waiting.has(lead.id);
      store.transaction(() => {
        // Same terminal semantics as endRun, except carried workers and their queued work move to the new run.
        for (const gate of store.gates(run.id).filter((item) => item.status === 'pending')) {
          if (store.decideGate(gate.id, 'expired', 'phase ended')) store.addEvent(run.id, null, 'gate_decided',
            { gate: gate.id, kind: gate.kind, subject: gate.subjectAgent, status: 'expired', reason: 'new phase' });
        }
        for (const review of activeReviews) {
          if (store.decideReview(review.id, 'failed', null, [])) store.addMessage(run.id, null, run.leadAgentId, 'system',
            `Review round ${review.round} for ${review.subjectWorker} failed because the phase ended.`);
        }
        for (const worker of workers) if (!carry.includes(worker.id)) store.cancelQueued(worker.id);
        store.cancelQueued(lead.id);
        store.endRun(run.id, carry);
        if (wasWaiting) store.addEvent(run.id, lead.id, 'wait_end', { reason: 'run_ended', nextPhase: newRunId });
        store.addEvent(run.id, null, 'run_ended', { nextPhase: newRunId, carried: carry, ended });
        finalizeOld();
        store.createRun(newRunId, newLeadId, run.projectPath, run.mergeStrategy ?? 'local', run.id);
        store.createAgent({ id: newLeadId, runId: newRunId, role: 'lead', provider: lead.provider,
          providerSessionId: lead.providerSessionId, appSessionId: lead.appSessionId, cwd: lead.cwd, status: 'lead' });
        for (const id of carry) store.reassignAgentRun(id, newRunId);
        initialize(newRunId, newLeadId);
        store.addEvent(newRunId, newLeadId, 'run_started', { provider: lead.provider, parentRunId: run.id, carried: carry });
        for (const id of carry) {
          const gates = pendingGates.filter((gate) => gate.subjectAgent === id).length;
          const reviews = activeReviews.filter((review) => review.subjectWorker === id).length;
          if (gates || reviews) store.addMessage(newRunId, null, newLeadId, 'system',
            `${id} was carried into this phase; ${gates} pending gate(s) expired and ${reviews} active review(s) failed at the phase boundary. Request fresh review/merge gates when it is ready.`);
        }
      });
      this.context.runtime.waiting.delete(lead.id);
      this.context.runtime.waitHadUnfinished.delete(lead.id);
      this.context.runtime.leases.delete(lead.id);
      for (const id of carry) if (store.agent(id)?.status !== 'paused') this.context.deliver(id);
      return { runId: newRunId, leadId: newLeadId, carried: carry, ended };
    });
  }

  /** Completes a stop that endRun persisted but did not finish (restart, or an endRun that died). ending_at stays. */
  finishStop(runId: string, data: Record<string, unknown>) {
    this.stopRun(runId);
    if (!this.context.deps.store.hasEvent(runId, 'run_ended')) this.context.deps.store.addEvent(runId, null, 'run_ended', data);
  }

  /** tick(): a run marked ending for ENDING_RETRY_MS with no endRun in progress here gets its stop finished. */
  retryStalledStops() {
    const { store } = this.context.deps;
    for (const { runId, ageMs } of store.endingRuns()) {
      if (ageMs < ENDING_RETRY_MS || this.context.runtime.endRunsInProgress.has(runId) || this.context.runtime.finishing.has(runId)) continue;
      const run = store.run(runId);
      const lead = run && store.agent(run.leadAgentId);
      if (!lead) continue;
      this.context.runtime.finishing.add(runId);
      this.context.log('finishing a stalled run stop', { runId, ageMs });
      this.context.track(this.context.withLeadRepo(lead, async () => this.finishStop(runId, { recovered: true, retried: true }))
        .catch((e: unknown) => this.context.log('stalled stop failed', { runId, error: e }))
        .finally(() => this.context.runtime.finishing.delete(runId)));
    }
  }

  /** Whether turns, spawns, gate decisions and merges may still happen in this run. */
  runOpen(runId: string): boolean {
    const run = this.context.deps.store.run(runId);
    return !!run && run.status === 'active' && !run.ending;
  }

  /** The stop barrier of endRun. Synchronous on purpose. False when the run had already ended. */
  stopRun(runId: string): boolean {
    const { store } = this.context.deps;
    const run = store.run(runId);
    if (!run || run.status !== 'active') return false;
    store.transaction(() => {
      for (const gate of store.gates(run.id).filter((g) => g.status === 'pending')) {
        if (!store.decideGate(gate.id, 'expired', 'run ended')) continue;
        store.addEvent(run.id, null, 'gate_decided', {
          gate: gate.id, kind: gate.kind, subject: gate.subjectAgent, status: 'expired', reason: 'the run ended', comment: null,
        });
      }
      for (const review of store.reviews(run.id).filter((r) => r.status === 'pending' || r.status === 'running')) {
        if (store.decideReview(review.id, 'failed', null, [])) {
          store.addMessage(run.id, null, run.leadAgentId, 'system',
            `Review round ${review.round} for ${review.subjectWorker} failed because the run ended.`);
        }
      }
      for (const a of store.agents(run.id)) store.cancelQueued(a.id, a.id === run.leadAgentId);
      store.endRun(run.id);
    });
    // A lead blocked in wait_for_agents stops waiting now; its next poll is told the run ended.
    if (this.context.runtime.waiting.delete(run.leadAgentId)) {
      this.context.runtime.waitHadUnfinished.delete(run.leadAgentId);
      store.addEvent(run.id, run.leadAgentId, 'wait_end', { reason: 'run_ended' });
    }
    this.context.runtime.leases.delete(run.leadAgentId);
    return true;
  }

  async removeRunWorktrees(runId: string, lead: AgentDTO): Promise<FailedWorktree[]> {
    const { store, git } = this.context.deps;
    const failed: FailedWorktree[] = [];
    for (const a of store.agents(runId)) {
      if (!a.worktreePath) continue; // includes a merged worker whose post-merge removal failed
      const busy = await this.stillWorking(a); // CloudCLI HTTP: never under the repository lock
      if (busy) { failed.push({ agentId: a.id, path: a.worktreePath, reason: busy }); continue; }
      const kept = await this.context.withLeadRepo(lead, async (): Promise<string | null> => {
        const cur = store.agent(a.id);
        if (!cur?.worktreePath || cur.worktreePath !== a.worktreePath) return null; // removed or changed meanwhile
        if (this.workerInFlight(cur.id)) return 'still running';
        try {
          if (!cur.branch) throw new Error(`${cur.worktreePath} has no recorded branch; it was left in place`);
          store.assertOwner();
          await git.removeOwnedWorktree(lead.cwd, cur.worktreePath, cur.branch);
          store.updateAgent(cur.id, { worktreePath: null });
          return null;
        } catch (e) {
          this.context.log('worktree remove failed', { runId, agentId: cur.id, error: e });
          return (e as Error).message.split('\n')[0];
        }
      });
      if (kept) failed.push({ agentId: a.id, path: a.worktreePath, reason: kept });
    }
    return failed;
  }

  /** Why an agent's worktree must not be deleted yet, or null when it is provably idle. */
  async stillWorking(a: AgentDTO): Promise<string | null> {
    if (this.workerInFlight(a.id)) return 'still running';
    const processing = await this.processing(a);
    if (processing === true) return 'still running';
    if (processing === null) return 'session state unknown (CloudCLI cannot confirm it is idle)';
    return this.workerInFlight(a.id) ? 'still running' : null; // re-checked after the await
  }

  /**
 * A lead still blocked in gate_wait / gate_decide / wait_for_agents when the user ended its run gets the
 * outcome instead of "not part of a run". null = not such a call.
 */
  endedRunAnswer(req: ToolRequest): string | null {
    const { store } = this.context.deps;
    if (!['gate_wait', 'gate_decide', 'wait_for_agents'].includes(req.tool)) return null;
    const { provider, providerSessionId } = req.caller;
    if (!provider || !providerSessionId) return null;
    const agent = store.latestAgentByProviderSession(provider, providerSessionId);
    const run = agent ? store.run(agent.runId) : null;
    if (!agent || !run || run.status === 'active' || run.leadAgentId !== agent.id) return null;
    const stop = 'Stop working on this run and END YOUR TURN.';
    if (req.tool === 'wait_for_agents') {
      if (this.context.runtime.waiting.delete(agent.id)) {
        this.context.runtime.waitHadUnfinished.delete(agent.id);
        store.addEvent(run.id, agent.id, 'wait_end', { reason: 'run_ended' });
      }
      return `The user ended run ${run.id}; its workers no longer run. ${stop}`;
    }
    const gate = store.gate(Number(req.args.gate));
    if (!gate || gate.runId !== run.id) return null;
    if (gate.status === 'expired' || gate.status === 'pending') {
      return `Gate #${gate.id} EXPIRED: the user ended run ${run.id} before deciding it. `
        + `Nothing was ${gate.kind === 'merge' ? 'merged' : 'approved'}. ${stop}`;
    }
    return `Gate #${gate.id} was ${gate.status} before the user ended run ${run.id}. ${stop}`;
  }

  recordWorkspaceEvent(runId: string, agentId: string,
    type: 'workspace_archived' | 'workspace_deleted' | 'workspace_cleanup_failed', kind: 'project' | 'session',
    failure?: { target: string; action: 'archive' | 'delete'; error: string }) {
    const { store } = this.context.deps;
    const run = store.run(runId) ?? fail(`No run ${runId}`);
    const agent = store.agent(agentId) ?? fail(`No agent ${agentId}`);
    if (agent.runId !== run.id) fail(`${agentId} is not part of run ${run.id}`);
    const lead = store.agent(run.leadAgentId)!;
    const canonical = (value: string) => {
      const resolved = path.resolve(value);
      try { return fs.realpathSync(resolved); } catch { return resolved; }
    };
    if (agent.id === run.leadAgentId) fail('The lead project and session cannot be cleaned up.');
    // Deletion is terminal. A stale host callback must not resurrect a cleanup failure after it succeeded.
    if (type === 'workspace_cleanup_failed' && store.workspaceDeleted(run.id, agent.id, kind)) return { ok: true };
    if (kind === 'session') {
      const allowedStatus = run.status === 'ended' || ['reported', 'idle', 'ended'].includes(agent.status);
      if (agent.branch || !allowedStatus || !agent.appSessionId || agent.appSessionId === lead.appSessionId) {
        fail('Only finished read-only worker sessions can be cleaned up.');
      }
      if (type === 'workspace_cleanup_failed') {
        if (!failure || failure.target !== agent.appSessionId) fail('Cleanup failure target does not match the worker session.');
        const failed = failure!;
        store.addEvent(run.id, agent.id, type, { kind, target: failed.target, action: failed.action, error: failed.error });
      } else store.addEvent(run.id, agent.id, type, { kind, sessionId: agent.appSessionId });
      return { ok: true };
    }
    const projectPath = canonical(agent.cwd);
    const leadPath = canonical(lead.cwd);
    const repoPath = canonical(run.projectPath);
    const container = `${repoPath}-worktrees`;
    const relative = path.relative(container, projectPath);
    const allowedStatus = run.status === 'ended' || agent.status === 'merged' || agent.status === 'ended';
    if (!agent.branch || !allowedStatus || projectPath === leadPath || projectPath === repoPath
      || !relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      fail('Only merged/ended writer projects can be cleaned up.');
    }
    if (type === 'workspace_cleanup_failed') {
      if (!failure || canonical(failure.target) !== projectPath) fail('Cleanup failure target does not match the worker project.');
      const failed = failure!;
      store.addEvent(run.id, agent.id, type, { kind, target: projectPath, action: failed.action, error: failed.error });
    } else store.addEvent(run.id, agent.id, type, { kind, projectPath });
    return { ok: true };
  }
}

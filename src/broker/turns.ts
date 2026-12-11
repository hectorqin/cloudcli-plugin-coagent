/** Turn execution and restart recovery for broker-owned and detached CloudCLI sessions. */
import type { AgentDTO, MessageDTO, Provider } from '../shared/protocol.js';
import { SUPPORTED_PROVIDERS } from '../shared/protocol.js';
import { clipLine, describeEvent, firstLine, pushActivity } from './helpers.js';
import { detectQuota, formatUtc, MAX_PAUSE_MS, type QuotaHit } from './quota.js';
import { extractUsage, mergeUsage, type TurnUsage } from './usage.js';
import type { BaseFeatureContext } from './feature.js';
import { BACKOFF_MAX, BACKOFF_MIN, DETACHED_CHECK_MS, ORPHAN_NOTE } from './constants.js';

export interface TurnContext extends BaseFeatureContext {
  checkBudgetWarning(runId: string): void;
  autoEndReportedReadOnly(agentId: string): void;
  consumePendingAutoReview(agent: AgentDTO, reason: string): void;
  finishStop(runId: string, data: Record<string, unknown>): void;
  kick(): void;
  markReviewProviderUnavailable(provider: Provider, until: number): void;
  pause(agent: AgentDTO, hit: QuotaHit, error: string, nudge: boolean): void;
  processing(agent: AgentDTO): Promise<boolean | null>;
  providerUnavailableUntil(provider: Provider): number | null;
  providerCapError(runId: string, provider: Provider): string | null;
  quotaBackoffMinutes(): number;
  requestReview(runId: string, lead: AgentDTO, workerId: string, focus: string | null,
    override: Provider | null, auto: boolean): Promise<string>;
  reviewExemptForAgent(lead: AgentDTO, worker: AgentDTO): Promise<boolean>;
  sweepOrphans(): { requeued: MessageDTO[]; closed: MessageDTO[]; };
}

export class TurnService {
  constructor(private context: TurnContext) { }

  /**
 * Startup recovery (awaited by server.ts before serving). Nothing is in flight in this fresh process, so for each
 * worker still marked starting/running CloudCLI is asked whether its session is still processing:
 *  - false → `interrupted`: the lead decides (continue via send_message, or end_agent);
 *  - true  → stays `running`, detached from us: re-checked every DETACHED_CHECK_MS; its report_result still counts;
 *  - null (unknown) → `interrupted`, and end_agent refuses to delete its worktree until CloudCLI says idle.
 * Its in-flight messages are closed either way (never re-sent automatically). Orphaned lead dispatches whose
 * lease expired go back to the queue; younger ones are swept by later ticks.
 */
  async recover(): Promise<{ interrupted: string[]; detached: string[]; requeued: number[]; }> {
    const { store } = this.context.deps;
    const interrupted: { a: AgentDTO; known: boolean; }[] = [];
    const detached: AgentDTO[] = [];
    // A writable spawn records its deterministic worktree before invoking git. If no agent row committed, the
    // worktree/branch can contain no accepted task and is safe to compensate; otherwise only clear the intent.
    for (const operation of store.pendingOperations()) {
      if (operation.kind !== 'spawn_worktree') continue;
      const agentId = String(operation.payload.agentId ?? '');
      const repo = String(operation.payload.repo ?? '');
      const worktreePath = String(operation.payload.worktreePath ?? '');
      const branch = String(operation.payload.branch ?? '');
      const existingAgent = store.agent(agentId);
      if (operation.state === 'pending' && !existingAgent) {
        // The process may have died in the few instructions between git success and marking this `created`.
        // Ownership cannot be proven, so preserve both data and the operation for diagnostics/manual cleanup.
        this.context.log('ambiguous interrupted spawn preserved', { operation: operation.id, agentId, worktreePath, branch });
        continue;
      }
      if (operation.state === 'created' && !existingAgent && repo && worktreePath && branch) {
        await this.context.deps.git.discardWorktree(repo, worktreePath, branch);
        this.context.log('compensated interrupted spawn', { agentId, worktreePath, branch });
      }
      store.completeOperation(operation.id);
    }
    // Close every turn row left open by the previous process; detached CloudCLI work is tracked separately below.
    store.interruptOpenTurns(this.context.runtime.openTurns);
    // An endRun that the previous process did not finish: complete the stop (cleanup stays retryable from the tab).
    for (const run of store.markedRuns()) this.context.finishStop(run.id, { recovered: true });
    for (const a of store.activeRunAgents()) {
      if (a.role === 'lead' || store.busy.has(a.id) || this.context.runtime.dispatches.has(a.id)) continue;
      const inFlight = store.dispatching(a.id);
      if (a.status !== 'starting' && a.status !== 'running') {
        store.markDelivered(inFlight.map((m) => m.id)); // e.g. reported before the stream closed
        this.context.consumePendingAutoReview(a, 'the broker restarted before it could start');
        continue;
      }
      // Spawned, but its first turn was never dispatched: nothing ran, so it is simply delivered later.
      if (a.status === 'starting' && !inFlight.length && !store.everDispatched(a.id)) continue;
      const processing = await this.context.processing(a);
      const now = store.agent(a.id)!;
      if (now.status !== a.status || store.busy.has(a.id)) continue; // changed while we asked
      const ids = inFlight.map((m) => m.id);
      if (processing === true) {
        this.context.consumePendingAutoReview(a, 'the broker detached from its still-running turn');
        store.transaction(() => {
          store.markDelivered(ids);
          if (a.status === 'starting') store.updateAgent(a.id, { status: 'running' });
          store.addEvent(a.runId, a.id, 'recovered', { status: 'detached', previous: a.status, messages: ids });
        });
        this.context.runtime.detached.set(a.id, this.context.now() + DETACHED_CHECK_MS);
        detached.push(a);
        continue;
      }
      this.context.consumePendingAutoReview(a, 'its turn was interrupted during broker recovery');
      store.transaction(() => {
        store.updateAgent(a.id, { status: 'interrupted' });
        store.markDelivered(ids);
        store.addEvent(a.runId, a.id, 'recovered', { status: 'interrupted', previous: a.status, messages: ids, sessionState: processing === false ? 'idle' : 'unknown' });
      });
      interrupted.push({ a, known: processing === false });
    }
    const runs = new Set([...interrupted.map((x) => x.a.runId), ...detached.map((a) => a.runId)]);
    for (const runId of runs) {
      const lead = store.run(runId)!.leadAgentId;
      const line = (a: AgentDTO, extra = '') =>
        `- ${a.id} (${a.role}, was ${a.status})${a.branch ? ` — branch ${a.branch}, worktree ${a.worktreePath}` : ''}${extra}`;
      const ints = interrupted.filter((x) => x.a.runId === runId);
      const dets = detached.filter((a) => a.runId === runId);
      const parts = ['The coagent broker restarted while these workers were in the middle of a turn.'];
      if (ints.length) {
        parts.push(`Interrupted (their session is no longer running a turn, or CloudCLI could not tell):\n${ints.map((x) => line(x.a, x.known ? '' : ' — session state unknown: its worktree cannot be deleted for now')).join('\n')}\n\n`
          + `${ORPHAN_NOTE} For each one, decide:\n`
          + '- continue or retry it in the same session: send_message it (e.g. "You were interrupted; check the state of '
          + 'your work and continue the task"), or\n'
          + '- stop it: end_agent it (add remove_worktree: true to also delete its unmerged worktree). This frees its slot.');
      }
      if (dets.length) {
        parts.push(`Still running in CloudCLI (the broker lost track of the turn but it continues):\n${dets.map((a) => line(a)).join('\n')}\n`
          + 'Their report_result still reaches you. If one ends without reporting, you will be told.');
      }
      store.addMessage(runId, null, lead, 'system', parts.join('\n\n'));
    }
    const { requeued } = this.context.sweepOrphans();
    if (interrupted.length || detached.length) {
      this.context.log('recovery', { interrupted: interrupted.map((x) => x.a.id), detached: detached.map((a) => a.id) });
    }
    this.context.kick();
    return { interrupted: interrupted.map((x) => x.a.id), detached: detached.map((a) => a.id), requeued: requeued.map((m: MessageDTO) => m.id) };
  }

  /** Follows workers whose turn outlived a restart until CloudCLI reports their session idle. */
  async checkDetached() {
    if (this.context.runtime.checkingDetached || !this.context.runtime.detached.size) return;
    this.context.runtime.checkingDetached = true;
    try {
      const { store } = this.context.deps;
      for (const [id, due] of [...this.context.runtime.detached]) {
        if (due > this.context.now()) continue;
        const a = store.agent(id);
        if (!a || !['running', 'reported'].includes(a.status) || store.run(a.runId)?.status !== 'active') {
          this.context.runtime.detached.delete(id); continue;
        }
        const processing = await this.context.processing(a);
        if (processing !== false) { this.context.runtime.detached.set(id, this.context.now() + DETACHED_CHECK_MS); continue; }
        this.context.runtime.detached.delete(id);
        const now = store.agent(id)!;
        if (now.status === 'reported') { this.context.autoEndReportedReadOnly(id); continue; }
        if (now.status !== 'running') continue; // it reported (or was ended) meanwhile
        store.transaction(() => {
          store.updateAgent(id, { status: 'idle' });
          store.addEvent(a.runId, id, 'recovered', { status: 'finished' });
          store.addMessage(a.runId, null, store.run(a.runId)!.leadAgentId, 'system',
            `${id}'s turn (still running when the broker restarted) has finished without report_result. `
            + `Check its work, then send_message it to continue or end_agent it.`);
        });
      }
    } finally {
      this.context.runtime.checkingDetached = false;
    }
  }

  /** Polls CloudCLI session status for busy workers so C6 `needsInput` stays accurate even without SSE approval events. */
  async checkNeedsInput() {
    const { store, cloudcli } = this.context.deps;
    if (!store.busy.size) { this.context.runtime.needsInput.clear(); return; }
    const caps = await cloudcli.capabilities().catch(() => null);
    if (caps?.needsInput !== true) return;
    const now = this.context.now();
    for (const id of [...store.busy]) {
      const last = this.context.runtime.needsInputCheckedAt.get(id) ?? 0;
      if (now - last < 2_000) continue;
      let a: AgentDTO | null;
      try { a = store.agent(id); } catch (e) { if ((e as { code?: string }).code === 'ERR_INVALID_STATE') return; throw e; }
      if (!a || a.role === 'lead') continue;
      const sid = a.appSessionId ?? a.providerSessionId;
      if (!sid) continue;
      this.context.runtime.needsInputCheckedAt.set(id, now);
      const st = await cloudcli.sessionStatus(sid).catch(() => ({ processing: null, needsInput: null }));
      if (!store.busy.has(id)) { this.context.runtime.needsInput.delete(id); continue; }
      if (st.needsInput === true) this.context.runtime.needsInput.add(id);
      else if (st.needsInput === false) this.context.runtime.needsInput.delete(id);
    }
  }

  /**
 * The session a worker's NEW session nests under in CloudCLI's sidebar: the lead's (app id, else provider id). null
 * for the lead itself, and unless the host says it supports child sessions (unknown = no).
 */
  async parentSessionFor(agent: AgentDTO): Promise<string | null> {
    if (agent.role === 'lead') return null;
    const lead = this.context.deps.store.agent(this.context.deps.store.run(agent.runId)!.leadAgentId);
    const parent = lead && lead.id !== agent.id ? lead.appSessionId ?? lead.providerSessionId : null;
    if (!parent) return null;
    return (await this.context.deps.cloudcli.capabilities()).childSessions === true ? parent : null;
  }

  /**
 * Sends one turn carrying the claimed (dispatching) messages `msgIds` to an agent's session through CloudCLI.
 * They become delivered when the turn was accepted and finished, and go back to the queue otherwise.
 */
  async runTurn(agent: AgentDTO, message: string, msgIds: number[]): Promise<boolean> {
    const { store, cloudcli } = this.context.deps;
    store.assertOwner();
    if (store.busy.has(agent.id)) { store.requeue(msgIds); return false; }
    store.busy.add(agent.id);
    store.busySince.set(agent.id, this.context.now());
    this.context.runtime.dispatches.set(agent.id, msgIds);
    const isLead = agent.role === 'lead';
    if (!isLead) store.updateAgent(agent.id, { status: 'running' });
    let res;
    let started = false;
    let dispatchAcked = false;
    let turnId: number | null = null;
    let lastUsage: TurnUsage | null = null;
    const openTurn = () => {
      if (turnId !== null) return;
      turnId = store.startTurn(agent.id, agent.runId);
      this.context.runtime.openTurns.add(turnId);
      if (lastUsage) store.setTurnUsage(turnId, lastUsage);
    };
    try {
      const sessionId = agent.appSessionId ?? agent.providerSessionId;
      res = await cloudcli.send(
        { projectPath: agent.cwd, provider: agent.provider, sessionId, message,
          parentSessionId: sessionId ? null : await this.parentSessionFor(agent), model: agent.model,
          permissionMode: agent.permissionMode, effort: agent.effort },
        (appId) => {
          // CloudCLI only announces the session once it accepted the run, so a 409 never opens a turn.
          started = true;
          // Acceptance is the durable acknowledgement boundary. The agent can act as soon as CloudCLI emits this;
          // persisting it synchronously here prevents a broker killed before the response stream closes from
          // replaying messages the agent already saw.
          try {
            store.completeDispatch(msgIds);
            dispatchAcked = true;
          } catch (error) {
            // The stream callback must never throw: CloudCLI has accepted the turn. Retry the durable ack after send()
            // settles; until then recovery treats this as possibly accepted rather than blindly replaying it.
            this.context.log('acceptance acknowledgement delayed', { agentId: agent.id, messages: msgIds, error });
          }
          try {
            openTurn();
            store.addEvent(agent.runId, agent.id, 'turn_start', { turn: turnId });
            if (!agent.appSessionId) store.updateAgent(agent.id, { appSessionId: appId });
          } catch (error) {
            // Do not throw through the SSE parser. Post-stream bookkeeping retries openTurn; a real lease loss also
            // makes the heartbeat terminate this process, while transient SQLite contention remains recoverable.
            this.context.log('acceptance bookkeeping delayed', { agentId: agent.id, error });
          }
        },
        (event) => {
          // Track C6 native permission/approval prompts directly from live SSE events when emitted.
          const kind = typeof event.kind === 'string' ? event.kind : typeof event.type === 'string' ? event.type : '';
          if (kind === 'permission_request' || kind === 'approval_request' || kind === 'permission-request') {
            this.context.runtime.needsInput.add(agent.id);
          } else if (kind === 'permission_resolved' || kind === 'tool_use' || kind === 'text') {
            this.context.runtime.needsInput.delete(agent.id);
          }
          // Merge ACP context snapshots with its bill; a post-settle snapshot must not erase a billed turn.
          const usage = extractUsage(event, agent.provider);
          if (usage) {
            lastUsage = mergeUsage(lastUsage, usage);
            if (turnId !== null) store.setTurnUsage(turnId, lastUsage);
          }
          const text = describeEvent(event);
          if (!text) return;
          store.activity.set(agent.id, pushActivity(store.activity.get(agent.id) ?? [], event, text, new Date(this.context.now()).toISOString()));
        },
      );
    } catch (e) {
      res = { status: 'error' as const, error: (e as Error).message };
    } finally {
      store.busy.delete(agent.id);
      store.busySince.delete(agent.id);
      this.context.runtime.dispatches.delete(agent.id);
      this.context.runtime.needsInput.delete(agent.id);
      this.context.runtime.needsInputCheckedAt.delete(agent.id);
    }
    // Once CloudCLI accepted the turn the agent has seen the messages and may have acted on them: never re-send
    // them automatically. Only a 409 or an error before acceptance puts them back in the queue.
    // An aborted run was accepted (CloudCLI only aborts a registered run), so it is closed like any accepted turn.
    const accepted = started || res.status === 'ok' || res.status === 'aborted';
    if (accepted) {
      if (!dispatchAcked) store.completeDispatch(msgIds);
    } else {
      store.requeue(msgIds);
      if (store.run(agent.runId)?.status !== 'active') store.cancelQueued(agent.id); // the run ended meanwhile
    }
    if (accepted) {
      openTurn(); // a run that finished without announcing its session still was a turn
      const id = turnId!;
      store.finishTurn(id, res.status === 'error' ? 'error' : res.status === 'aborted' ? 'aborted' : 'ok');
      this.context.checkBudgetWarning(agent.runId);
      this.context.runtime.openTurns.delete(id);
      store.addEvent(agent.runId, agent.id, 'turn_end', res.status === 'error' ? { ok: false, error: res.error, turn: id }
        : res.status === 'aborted' ? { ok: false, aborted: true, turn: id } : { ok: true, turn: id });
    }
    const now = store.agent(agent.id)!;
    if (!isLead && accepted && !now.writable && now.status === 'reported') this.context.autoEndReportedReadOnly(agent.id);

    if (res.status === 'busy') {
      const prev = this.context.runtime.backoff.get(agent.id)?.ms ?? 0;
      const ms = Math.min(BACKOFF_MAX, prev ? prev * 2 : BACKOFF_MIN);
      this.context.runtime.backoff.set(agent.id, { until: this.context.now() + ms, ms });
      if (!isLead && now.status === 'running') store.updateAgent(agent.id, { status: 'idle' });
      return false;
    }
    if (res.status === 'error') {
      const failedReview = !isLead ? store.reviewForReviewer(agent.id) : null;
      if (failedReview) {
        const quota = detectQuota(res.error, this.context.now(), { terminal: res.terminal === true });
        const usableReset = quota?.resetAt && quota.resetAt > this.context.now() && quota.resetAt - this.context.now() <= MAX_PAUSE_MS;
        const unavailableUntil = usableReset ? quota!.resetAt! : this.context.now() + this.context.quotaBackoffMinutes() * 60_000;
        if (quota) this.context.markReviewProviderUnavailable(agent.provider, unavailableUntil);
        const next = SUPPORTED_PROVIDERS.find((candidate) => candidate !== agent.provider
          && this.context.providerUnavailableUntil(candidate) === null
          && !store.agents(agent.runId).some((x) => x.provider === candidate && x.status === 'paused')
          && this.context.providerCapError(agent.runId, candidate) === null);
        const nextAvailable = next !== undefined;
        store.transaction(() => {
          store.decideReview(failedReview.id, 'failed', null, []);
          store.updateAgent(agent.id, { status: 'ended', lastError: res.error });
          store.cancelQueued(agent.id);
          store.addEvent(agent.runId, agent.id, 'agent_ended', { by: 'review protocol', review: failedReview.id, failed: true });
          store.addMessage(agent.runId, null, store.run(agent.runId)!.leadAgentId, 'system',
            `Review round ${failedReview.round} for ${failedReview.subjectWorker} failed${quota ? ` because ${agent.provider} hit a provider limit; ${agent.provider} is unavailable until ${formatUtc(unavailableUntil)}` : ''}: ${res.error}. `
            + `${nextAvailable ? `Retry with request_review(provider: "${next}").` : 'No fallback provider is currently enabled and available; wait or change provider settings before retrying.'}`);
        });
        this.context.kick();
        return false;
      }
      this.context.consumePendingAutoReview(now, `its turn failed: ${clipLine(res.error, 160)}`);
      // A worker out of provider quota is paused, not failed: it resumes in the same session when the quota resets.
      // (Only one that was mid-task: a worker that already reported, or was ended meanwhile, is handled as before.)
      const quota = !isLead && ['running', 'starting', 'idle', 'error'].includes(now.status)
        ? detectQuota(res.error, this.context.now(), { terminal: res.terminal === true }) : null;
      if (quota) {
        this.context.pause(now, quota, res.error, accepted);
        this.context.kick();
        return false;
      }
      this.context.log('turn failed', { runId: agent.runId, agentId: agent.id, error: res.error });
      const prev = this.context.runtime.backoff.get(agent.id)?.ms ?? 0;
      const ms = Math.min(BACKOFF_MAX, prev ? prev * 2 : BACKOFF_MIN);
      this.context.runtime.backoff.set(agent.id, { until: this.context.now() + ms, ms });
      const keep = isLead || ['reported', 'ended', 'interrupted'].includes(now.status);
      store.updateAgent(agent.id, { lastError: res.error, ...(keep ? {} : { status: 'error' }) });
      if (!isLead) {
        store.addMessage(agent.runId, null, store.run(agent.runId)!.leadAgentId, 'system', `${agent.id} failed: ${res.error}`);
      }
      this.context.kick();
      return false;
    }

    if (res.status === 'aborted') {
      // Quiet abort initiated by broker/lead/tab suppresses the redundant "The user aborted ..." lead notice.
      const quiet = this.context.runtime.quietAborting.delete(agent.id);
      this.context.runtime.backoff.delete(agent.id);
      if (res.appSessionId && !now.appSessionId) store.updateAgent(agent.id, { appSessionId: res.appSessionId });
      if (!isLead && now.status === 'running') {
        store.transaction(() => {
          store.updateAgent(agent.id, { status: 'idle' });
          if (!quiet) {
            store.addMessage(agent.runId, null, store.run(agent.runId)!.leadAgentId, 'system',
              `The user aborted ${agent.id}'s turn in CloudCLI before it reported. Its messages were not re-sent. `
              + `Check its work, then send_message it to continue, or end_agent it.`);
          }
        });
      }
      this.context.kick();
      return false;
    }
    this.context.runtime.backoff.delete(agent.id);
    if (res.appSessionId && !now.appSessionId) store.updateAgent(agent.id, { appSessionId: res.appSessionId });
    const appId = res.appSessionId ?? now.appSessionId;
    if (!now.providerSessionId && appId) {
      const info = cloudcli.sessionByAppId(appId);
      if (info?.providerSessionId) store.updateAgent(agent.id, { providerSessionId: info.providerSessionId });
    }
    if (!isLead && now.status === 'running') store.updateAgent(agent.id, { status: 'idle', lastError: null });
    const closed = store.agent(agent.id)!;
    const unfinishedReview = !isLead ? store.reviewForReviewer(agent.id) : null;
    if (unfinishedReview) {
      store.addMessage(agent.runId, null, store.run(agent.runId)!.leadAgentId, 'system',
        `${agent.id} ended its turn without report_review; send_message it, or end_agent ${agent.id} to replace it.`);
    }
    if (!isLead && closed.status === 'reported' && store.getJson(`autoReviewPending:${agent.id}`, false)) {
      store.setJson(`autoReviewPending:${agent.id}`, false);
      const lead = store.agent(store.run(agent.runId)!.leadAgentId)!;
      if (!(await this.context.reviewExemptForAgent(lead, closed))) {
        try { await this.context.requestReview(agent.runId, lead, agent.id, null, null, true); } catch (error) {
          store.addMessage(agent.runId, null, lead.id, 'system', `Automatic review for ${agent.id} could not start: ${firstLine(error)}`);
        }
      }
    }
    if (!isLead) this.context.autoEndReportedReadOnly(agent.id);
    this.context.kick();
    return true;
  }
}

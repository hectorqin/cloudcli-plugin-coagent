/** Turn execution and restart recovery for broker-owned and detached CloudCLI sessions. */
import type { AgentDTO, MessageDTO } from '../shared/protocol.js';
import { clipLine, describeEvent, firstLine, pushActivity } from './helpers.js';
import { detectQuota, formatUtc, MAX_PAUSE_MS } from './quota.js';
import { extractUsage, type TurnUsage } from './usage.js';
import { BrokerFeature, type FeatureContext } from './feature.js';

const ORPHAN_NOTE = 'Their turn may have partially executed (files half-edited, commands run), so their task was NOT re-sent automatically.';
const READONLY_ROLES = new Set(['planner', 'reviewer']);
const BACKOFF_MIN = 3_000;
const BACKOFF_MAX = 60_000;
export const DETACHED_CHECK_MS = 30_000;

export class TurnService extends BrokerFeature {
  constructor(context: FeatureContext) { super(context); }

  async recover(): Promise<{ interrupted: string[]; detached: string[]; requeued: number[] }> {
  const { store } = this.d;
  const interrupted: { a: AgentDTO; known: boolean }[] = [];
  const detached: AgentDTO[] = [];
  // No turn row survives a restart: whatever happens in CloudCLI now, this process never sees its end or usage.
  store.interruptOpenTurns(this.openTurns);
  // An endRun that the previous process did not finish: complete the stop (cleanup stays retryable from the tab).
  for (const run of store.markedRuns()) this.finishStop(run.id, { recovered: true });
  for (const a of store.activeRunAgents()) {
    if (a.role === 'lead' || store.busy.has(a.id) || this.dispatches.has(a.id)) continue;
    const inFlight = store.dispatching(a.id);
    if (a.status !== 'starting' && a.status !== 'running') {
      store.markDelivered(inFlight.map((m) => m.id)); // e.g. reported before the stream closed
      this.consumePendingAutoReview(a, 'the broker restarted before it could start');
      continue;
    }
    // Spawned, but its first turn was never dispatched: nothing ran, so it is simply delivered later.
    if (a.status === 'starting' && !inFlight.length && !store.everDispatched(a.id)) continue;
    const processing = await this.processing(a);
    const now = store.agent(a.id)!;
    if (now.status !== a.status || store.busy.has(a.id)) continue; // changed while we asked
    const ids = inFlight.map((m) => m.id);
    if (processing === true) {
      this.consumePendingAutoReview(a, 'the broker detached from its still-running turn');
      store.transaction(() => {
        store.markDelivered(ids);
        if (a.status === 'starting') store.updateAgent(a.id, { status: 'running' });
        store.addEvent(a.runId, a.id, 'recovered', { status: 'detached', previous: a.status, messages: ids });
      });
      this.detached.set(a.id, this.now() + DETACHED_CHECK_MS);
      detached.push(a);
      continue;
    }
    this.consumePendingAutoReview(a, 'its turn was interrupted during broker recovery');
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
      parts.push(`Interrupted (their session is no longer running a turn, or CloudCLI could not tell):\n${
        ints.map((x) => line(x.a, x.known ? '' : ' — session state unknown: its worktree cannot be deleted for now')).join('\n')}\n\n`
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
  const { requeued } = this.sweepOrphans();
  if (interrupted.length || detached.length) {
    this.log('recovery', { interrupted: interrupted.map((x) => x.a.id), detached: detached.map((a) => a.id) });
  }
  this.kick();
  return { interrupted: interrupted.map((x) => x.a.id), detached: detached.map((a) => a.id), requeued: requeued.map((m: MessageDTO) => m.id) };
}

  async checkDetached() {
  if (this.checkingDetached || !this.detached.size) return;
  this.checkingDetached = true;
  try {
    const { store } = this.d;
    for (const [id, due] of [...this.detached]) {
      if (due > this.now()) continue;
      const a = store.agent(id);
      if (!a || !['running', 'reported'].includes(a.status) || store.run(a.runId)?.status !== 'active') {
        this.detached.delete(id); continue;
      }
      const processing = await this.processing(a);
      if (processing !== false) { this.detached.set(id, this.now() + DETACHED_CHECK_MS); continue; }
      this.detached.delete(id);
      const now = store.agent(id)!;
      if (now.status === 'reported') { this.autoEndReportedReadOnly(id); continue; }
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
    this.checkingDetached = false;
  }
}

  async parentSessionFor(agent: AgentDTO): Promise<string | null> {
  if (agent.role === 'lead') return null;
  const lead = this.d.store.agent(this.d.store.run(agent.runId)!.leadAgentId);
  const parent = lead && lead.id !== agent.id ? lead.appSessionId ?? lead.providerSessionId : null;
  if (!parent) return null;
  return (await this.d.cloudcli.capabilities()).childSessions === true ? parent : null;
}

  async runTurn(agent: AgentDTO, message: string, msgIds: number[]): Promise<boolean> {
  const { store, cloudcli } = this.d;
  if (store.busy.has(agent.id)) { store.requeue(msgIds); return false; }
  store.busy.add(agent.id);
  store.busySince.set(agent.id, this.now());
  this.dispatches.set(agent.id, msgIds);
  const isLead = agent.role === 'lead';
  if (!isLead) store.updateAgent(agent.id, { status: 'running' });
  let res;
  let started = false;
  let turnId: number | null = null;
  let lastUsage: TurnUsage | null = null;
  const openTurn = () => {
    if (turnId !== null) return;
    turnId = store.startTurn(agent.id, agent.runId);
    this.openTurns.add(turnId);
    if (lastUsage) store.setTurnUsage(turnId, lastUsage);
  };
  try {
    const sessionId = agent.appSessionId ?? agent.providerSessionId;
    res = await cloudcli.send(
      { projectPath: agent.cwd, provider: agent.provider, sessionId, message, parentSessionId: sessionId ? null : await this.parentSessionFor(agent) },
      (appId) => {
        // CloudCLI only announces the session once it accepted the run, so a 409 never opens a turn.
        started = true;
        openTurn();
        store.addEvent(agent.runId, agent.id, 'turn_start', { turn: turnId });
        if (!agent.appSessionId) store.updateAgent(agent.id, { appSessionId: appId });
      },
      (event) => {
        // The last usage event of the turn wins (Claude: latest context snapshot; Codex: the turn's one bill).
        const usage = extractUsage(event, agent.provider);
        if (usage) {
          lastUsage = usage;
          if (turnId !== null) store.setTurnUsage(turnId, usage);
        }
        const text = describeEvent(event);
        if (!text) return;
        store.activity.set(agent.id, pushActivity(store.activity.get(agent.id) ?? [], event, text, new Date(this.now()).toISOString()));
      },
    );
  } catch (e) {
    res = { status: 'error' as const, error: (e as Error).message };
  } finally {
    store.busy.delete(agent.id);
    store.busySince.delete(agent.id);
    this.dispatches.delete(agent.id);
  }
  // Once CloudCLI accepted the turn the agent has seen the messages and may have acted on them: never re-send
  // them automatically. Only a 409 or an error before acceptance puts them back in the queue.
  // An aborted run was accepted (CloudCLI only aborts a registered run), so it is closed like any accepted turn.
  const accepted = started || res.status === 'ok' || res.status === 'aborted';
  if (accepted) store.completeDispatch(msgIds);
  else {
    store.requeue(msgIds);
    if (store.run(agent.runId)?.status !== 'active') store.cancelQueued(agent.id); // the run ended meanwhile
  }
  if (accepted) {
    openTurn(); // a run that finished without announcing its session still was a turn
    const id = turnId!;
    store.finishTurn(id, res.status === 'error' ? 'error' : res.status === 'aborted' ? 'aborted' : 'ok');
    this.openTurns.delete(id);
    store.addEvent(agent.runId, agent.id, 'turn_end', res.status === 'error' ? { ok: false, error: res.error, turn: id }
      : res.status === 'aborted' ? { ok: false, aborted: true, turn: id } : { ok: true, turn: id });
  }
  const now = store.agent(agent.id)!;
  if (!isLead && accepted && READONLY_ROLES.has(now.role) && now.status === 'reported') this.autoEndReportedReadOnly(agent.id);

  if (res.status === 'busy') {
    const prev = this.backoff.get(agent.id)?.ms ?? 0;
    const ms = Math.min(BACKOFF_MAX, prev ? prev * 2 : BACKOFF_MIN);
    this.backoff.set(agent.id, { until: this.now() + ms, ms });
    if (!isLead && now.status === 'running') store.updateAgent(agent.id, { status: 'idle' });
    return false;
  }
  if (res.status === 'error') {
    const failedReview = !isLead ? store.reviewForReviewer(agent.id) : null;
    if (failedReview) {
      const quota = detectQuota(res.error, this.now(), { terminal: res.terminal === true });
      const usableReset = quota?.resetAt && quota.resetAt > this.now() && quota.resetAt - this.now() <= MAX_PAUSE_MS;
      const unavailableUntil = usableReset ? quota!.resetAt! : this.now() + this.quotaBackoffMinutes() * 60_000;
      if (quota) this.markReviewProviderUnavailable(agent.provider, unavailableUntil);
      const next = agent.provider === 'claude' ? 'codex' : 'claude';
      const nextAvailable = this.providerUnavailableUntil(next) === null
        && !store.agents(agent.runId).some((x) => x.provider === next && x.status === 'paused');
      store.transaction(() => {
        store.decideReview(failedReview.id, 'failed', null, []);
        store.updateAgent(agent.id, { status: 'ended', lastError: res.error });
        store.cancelQueued(agent.id);
        store.addEvent(agent.runId, agent.id, 'agent_ended', { by: 'review protocol', review: failedReview.id, failed: true });
        store.addMessage(agent.runId, null, store.run(agent.runId)!.leadAgentId, 'system',
          `Review round ${failedReview.round} for ${failedReview.subjectWorker} failed${quota ? ` because ${agent.provider} hit a provider limit; ${agent.provider} is unavailable until ${formatUtc(unavailableUntil)}` : ''}: ${res.error}. `
          + `${nextAvailable ? `The next request_review will use ${next}.` : `Fallback ${next} is also unavailable; wait before retrying.`}`);
      });
      this.kick();
      return false;
    }
    this.consumePendingAutoReview(now, `its turn failed: ${clipLine(res.error, 160)}`);
    // A worker out of provider quota is paused, not failed: it resumes in the same session when the quota resets.
    // (Only one that was mid-task: a worker that already reported, or was ended meanwhile, is handled as before.)
    const quota = !isLead && ['running', 'starting', 'idle', 'error'].includes(now.status)
      ? detectQuota(res.error, this.now(), { terminal: res.terminal === true }) : null;
    if (quota) {
      this.pause(now, quota, res.error, accepted);
      this.kick();
      return false;
    }
    this.log('turn failed', { runId: agent.runId, agentId: agent.id, error: res.error });
    const prev = this.backoff.get(agent.id)?.ms ?? 0;
    const ms = Math.min(BACKOFF_MAX, prev ? prev * 2 : BACKOFF_MIN);
    this.backoff.set(agent.id, { until: this.now() + ms, ms });
    const keep = isLead || ['reported', 'ended', 'interrupted'].includes(now.status);
    store.updateAgent(agent.id, { lastError: res.error, ...(keep ? {} : { status: 'error' }) });
    if (!isLead) {
      store.addMessage(agent.runId, null, store.run(agent.runId)!.leadAgentId, 'system', `${agent.id} failed: ${res.error}`);
    }
    this.kick();
    return false;
  }

  if (res.status === 'aborted') {
    // The user stopped it on purpose: not a failure (no error status, no backoff), and nothing is re-sent.
    this.backoff.delete(agent.id);
    if (res.appSessionId && !now.appSessionId) store.updateAgent(agent.id, { appSessionId: res.appSessionId });
    if (!isLead && now.status === 'running') {
      store.transaction(() => {
        store.updateAgent(agent.id, { status: 'idle' });
        store.addMessage(agent.runId, null, store.run(agent.runId)!.leadAgentId, 'system',
          `The user aborted ${agent.id}'s turn in CloudCLI before it reported. Its messages were not re-sent. `
          + `Check its work, then send_message it to continue, or end_agent it.`);
      });
    }
    this.kick();
    return false;
  }
  this.backoff.delete(agent.id);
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
    if (!(await this.reviewExemptForAgent(lead, closed))) {
      try { await this.requestReview(agent.runId, lead, agent.id, null, null, true); } catch (error) {
        store.addMessage(agent.runId, null, lead.id, 'system', `Automatic review for ${agent.id} could not start: ${firstLine(error)}`);
      }
    }
  }
  if (!isLead) this.autoEndReportedReadOnly(agent.id);
  this.kick();
  return true;
}
}


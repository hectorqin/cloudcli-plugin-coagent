/** Structured review requests, exemptions, reviewer settlement support, and provider fallback. */
import type { AgentDTO, MergeSnapshot, Provider } from '../shared/protocol.js';
import { SUPPORTED_PROVIDERS } from '../shared/protocol.js';
import { fail, firstLine, isTestPath, reviewTask } from './helpers.js';
import { formatUtc } from './quota.js';
import type { BaseFeatureContext } from './feature.js';
import { ANTIGRAVITY_TOS_WARNING, MAX_WORKERS, READONLY_ROLES } from './constants.js';
import { markAntigravityWarning } from './provider-policy.js';

export interface ReviewContext extends BaseFeatureContext {
  deliver(agentId: string): void;
  runOpen(runId: string): boolean;
  slotHolders(runId: string, except?: string): AgentDTO[];
  uniqueId(prefix: string, taken: (id: string) => boolean): string;
  workerInFlight(agentId: string): boolean;
  providerCapError(runId: string, provider: Provider): string | null;
}

export class ReviewService {
  constructor(private context: ReviewContext) { }

  reviewExemptRoles(): string[] { return this.context.deps.store.getJson<string[]>('reviewExemptRoles', ['tester']); }

  setReviewExemptRoles(value: unknown) {
    if (!Array.isArray(value) || value.some((x) => typeof x !== 'string' || !x.trim())) {
      fail('reviewExemptRoles must be an array of role names');
    }
    const roles = value as string[];
    this.context.deps.store.setJson('reviewExemptRoles', [...new Set(roles.map((x: string) => x.trim().toLowerCase()))]);
  }

  /**
   * Tester exemption: every changed path, including a rename's source, must be a test file. Directories are anchored
   * at the repo root (`test/`, `tests/`, `__tests__/`); `*.test.*` / `*.spec.*` match at any depth. Renames count both
   * sides so `git mv src/x.ts test/x.ts` cannot move production code past review.
   */
  reviewExemptForFiles(role: string, files: MergeSnapshot['files']): boolean {
    const normalized = role.toLowerCase();
    if (!this.reviewExemptRoles().includes(normalized)) return false;
    if (normalized !== 'tester') return true;
    return files.length > 0 && files.every((f) => isTestPath(f.path) && (!f.oldPath || isTestPath(f.oldPath)));
  }

  /**
   * Auto-review's exemption check. It reads the committed branch only, so uncommitted work makes the tester
   * non-exempt (conservative); request_merge recomputes the exemption from the locked snapshot taken after commitAll.
   */
  async reviewExemptForAgent(lead: AgentDTO, worker: AgentDTO): Promise<boolean> {
    if (!this.reviewExemptRoles().includes(worker.role.toLowerCase())) return false;
    if (worker.role.toLowerCase() !== 'tester') return true;
    if (!worker.worktreePath || !worker.branch) return false;
    try {
      if ((await this.context.deps.git.status(worker.worktreePath)).trim()) return false;
      const snapshot = await this.context.deps.git.mergeSnapshot(lead.cwd, worker.worktreePath, worker.branch);
      return this.reviewExemptForFiles(worker.role, snapshot.files);
    } catch { return false; }
  }

  providerUnavailableUntil(provider: Provider): number | null {
    const all = this.context.deps.store.getJson<Partial<Record<Provider, string>>>('reviewProviderUnavailableUntil', {});
    const raw = all[provider];
    if (!raw) return null;
    const until = Date.parse(raw);
    if (Number.isFinite(until) && until > this.context.now()) return until;
    delete all[provider];
    this.context.deps.store.setJson('reviewProviderUnavailableUntil', all);
    return null;
  }

  markReviewProviderUnavailable(provider: Provider, until: number) {
    const all = this.context.deps.store.getJson<Partial<Record<Provider, string>>>('reviewProviderUnavailableUntil', {});
    all[provider] = new Date(until).toISOString();
    this.context.deps.store.setJson('reviewProviderUnavailableUntil', all);
  }

  /** Opens one immutable review round and starts its purpose-built read-only reviewer. */
  async requestReview(runId: string, lead: AgentDTO, wid: string, focus: string | null,
    override: Provider | null, automatic: boolean): Promise<string> {
    const { store } = this.context.deps;
    if (this.context.runtime.reviewing.has(wid)) fail(`A review request for ${wid} is already opening.`);
    this.context.runtime.reviewing.add(wid);
    try {
      const subject = store.agent(wid) ?? fail(`No worker "${wid}" in this run.`);
      if (subject.runId !== runId) fail(`No worker "${wid}" in this run.`);
      if (!subject.branch || !subject.worktreePath) fail(`${wid} is read-only and has no code to review.`);
      const worktreePath = subject.worktreePath!;
      const branch = subject.branch!;
      if (subject.status !== 'reported') fail(`${wid} must report_result before review (status: ${subject.status}).`);
      if (this.context.workerInFlight(wid)) {
        // An automatic review already waits for this turn to close: asking again is not an error.
        if (!automatic && store.getJson(`autoReviewPending:${wid}`, false)) {
          return `Automatic review for ${wid} is already queued; it starts when ${wid} finishes its turn. Call wait_for_agents for the verdict.`;
        }
        fail(`${wid} is still busy; wait for it to finish before review.`);
      }
      let active = store.latestReview(runId, wid);
      if (active && (active.status === 'pending' || active.status === 'running')) {
        const reviewer = active.reviewerAgent ? store.agent(active.reviewerAgent) : null;
        if (!reviewer || ['ended', 'error', 'interrupted'].includes(reviewer.status)) {
          store.decideReview(active.id, 'failed', null, []);
          store.addMessage(runId, null, lead.id, 'system', `Review round ${active.round} for ${wid} was marked failed because its reviewer is ${reviewer?.status ?? 'gone'}; opening a replacement round.`);
          active = store.latestReview(runId, wid);
        } else if (!automatic) {
          return `Review round ${active.round} for ${wid} is already ${active.status} (${active.reviewerAgent ?? 'reviewer'}); `
            + `call wait_for_agents for its verdict. To replace it instead, end_agent ${active.reviewerAgent ?? 'the reviewer'} and request again.`;
        } else {
          fail(`Review round ${active.round} for ${wid} is already ${active.status}. Use end_agent ${active.reviewerAgent ?? 'reviewer'} to replace it.`);
        }
      }
      const desired = override ?? (subject.provider === 'claude' ? 'codex' : 'claude');
      if (!SUPPORTED_PROVIDERS.includes(desired)) fail(`Unsupported provider "${desired}".`);
      const quotaPaused = store.agents(runId).some((x) => x.provider === desired && x.status === 'paused');
      const unavailableUntil = this.providerUnavailableUntil(desired);
      const desiredCap = this.context.providerCapError(runId, desired);
      const unavailable = unavailableUntil !== null || quotaPaused || desiredCap !== null;
      const provider = unavailable ? subject.provider : desired;
      const fallbackUnavailable = this.providerUnavailableUntil(provider) !== null
        || store.agents(runId).some((x) => x.provider === provider && x.status === 'paused')
        || this.context.providerCapError(runId, provider) !== null;
      if (fallbackUnavailable) fail(`Cannot start review: ${desired} is unavailable or capped and fallback ${provider} is also unavailable or capped. Wait for a worker to finish.`);
      const fallback = unavailable && provider !== desired
        ? ` The requested other provider (${desired}) is unavailable or capped${unavailableUntil ? ` until ${formatUtc(unavailableUntil)}` : ''}, so review fell back to ${provider}.`
        : '';
      const used = this.context.slotHolders(runId);
      if (used.length >= MAX_WORKERS) fail(`Worker limit reached (${MAX_WORKERS}); merge or end a worker before requesting review.`);

      const round = (active?.round ?? 0) + 1;
      const reviewerId = this.context.uniqueId('reviewer', (x: string) => !!store.agent(x));
      store.assertOwner();
      await this.context.deps.git.commitAll(worktreePath, `coagent: uncommitted work from ${subject.id} before review`);
      const snapshot = await this.context.deps.git.mergeSnapshot(lead.cwd, worktreePath, branch);
      const task = reviewTask(subject, store.resultDetails(subject.id)?.details, round, snapshot, focus, worktreePath);
      let antigravityWarning = false;
      store.transaction(() => {
        if (!this.context.runOpen(runId)) fail('This run has ended.');
        const cappedNow = this.context.providerCapError(runId, provider);
        if (cappedNow) fail(cappedNow, 409);
        const current = store.agent(wid)!;
        if (current.status !== 'reported' || current.worktreePath !== worktreePath) fail(`${wid} changed state while review was opening.`);
        store.createAgent({ id: reviewerId, runId, role: 'reviewer', provider, cwd: lead.cwd, status: 'starting', task });
        const reviewId = store.addReview(runId, wid, round, reviewerId, provider, snapshot.workerHead, 'running');
        store.addEvent(runId, reviewerId, 'spawned', { by: lead.id, role: 'reviewer', provider, review: reviewId, subject: wid, round });
        antigravityWarning = markAntigravityWarning(store, runId, reviewerId, provider);
        store.addMessage(runId, lead.id, reviewerId, 'message', task);
      });
      this.context.deliver(reviewerId);
      return `${automatic ? 'Automatically requested' : 'Requested'} review round ${round} for ${wid} at ${snapshot.workerHead.slice(0, 10)}. `
        + `Spawned ${reviewerId} on ${provider}.${fallback}${antigravityWarning ? `\n\n${ANTIGRAVITY_TOS_WARNING}` : ''}`;
    } finally {
      this.context.runtime.reviewing.delete(wid);
    }
  }

  failActiveReviewer(reviewerId: string, reason: string): boolean {
    const { store } = this.context.deps;
    const review = store.reviewForReviewer(reviewerId);
    if (!review || !store.decideReview(review.id, 'failed', null, [])) return false;
    const leadId = store.run(review.runId)!.leadAgentId;
    store.addMessage(review.runId, null, leadId, 'system',
      `Review round ${review.round} for ${review.subjectWorker} failed because ${reason}. Call request_review again.`);
    return true;
  }

  consumePendingAutoReview(agent: AgentDTO, reason: string) {
    const key = `autoReviewPending:${agent.id}`;
    if (!this.context.deps.store.getJson(key, false)) return;
    this.context.deps.store.setJson(key, false);
    this.context.deps.store.addMessage(agent.runId, null, this.context.deps.store.run(agent.runId)!.leadAgentId, 'system',
      `Automatic review for ${agent.id} did not start because ${reason}. Request review manually after the worker is ready.`);
  }

  /** Frees a read-only worker only after report_result was accepted and its turn is no longer running. */
  autoEndReportedReadOnly(agentId: string) {
    const { store } = this.context.deps;
    const worker = store.agent(agentId);
    if (!worker || !READONLY_ROLES.has(worker.role) || worker.status !== 'reported' || store.busy.has(worker.id)
      || this.context.runtime.detached.has(worker.id) || store.pendingCount(worker.id) > 0 || store.hasActiveReview(worker.id)) return;
    store.transaction(() => {
      const current = store.agent(agentId)!;
      if (current.status !== 'reported' || store.busy.has(current.id) || this.context.runtime.detached.has(current.id)
        || store.pendingCount(current.id) > 0 || store.hasActiveReview(current.id)) return;
      store.updateAgent(current.id, { status: 'ended' });
      store.addEvent(current.runId, current.id, 'agent_ended', { reason: 'auto', after: 'report' });
    });
  }
}

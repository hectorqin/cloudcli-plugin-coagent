/** Structured review requests, exemptions, reviewer settlement support, and provider fallback. */
import type { AgentDTO, MergeSnapshot, Provider } from '../shared/protocol.js';
import { SUPPORTED_PROVIDERS } from '../shared/protocol.js';
import { fail, firstLine, isTestPath, reviewTask } from './helpers.js';
import { formatUtc } from './quota.js';
import { BrokerFeature, type FeatureContext } from './feature.js';

const READONLY_ROLES = new Set(['planner', 'reviewer']);
const MAX_WORKERS = 4;

export class ReviewService extends BrokerFeature {
  constructor(context: FeatureContext) { super(context); }

  reviewExemptRoles(): string[] { return this.d.store.getJson<string[]>('reviewExemptRoles', ['tester']); }

  setReviewExemptRoles(value: unknown) {
  if (!Array.isArray(value) || value.some((x) => typeof x !== 'string' || !x.trim())) {
    fail('reviewExemptRoles must be an array of role names');
  }
  const roles = value as string[];
  this.d.store.setJson('reviewExemptRoles', [...new Set(roles.map((x: string) => x.trim().toLowerCase()))]);
}

  reviewExemptForFiles(role: string, files: MergeSnapshot['files']): boolean {
  const normalized = role.toLowerCase();
  if (!this.reviewExemptRoles().includes(normalized)) return false;
  if (normalized !== 'tester') return true;
  return files.length > 0 && files.every((f) => isTestPath(f.path) && (!f.oldPath || isTestPath(f.oldPath)));
}

  async reviewExemptForAgent(lead: AgentDTO, worker: AgentDTO): Promise<boolean> {
  if (!this.reviewExemptRoles().includes(worker.role.toLowerCase())) return false;
  if (worker.role.toLowerCase() !== 'tester') return true;
  if (!worker.worktreePath || !worker.branch) return false;
  try {
    if ((await this.d.git.status(worker.worktreePath)).trim()) return false;
    const snapshot = await this.d.git.mergeSnapshot(lead.cwd, worker.worktreePath, worker.branch);
    return this.reviewExemptForFiles(worker.role, snapshot.files);
  } catch { return false; }
}

  providerUnavailableUntil(provider: Provider): number | null {
  const all = this.d.store.getJson<Partial<Record<Provider, string>>>('reviewProviderUnavailableUntil', {});
  const raw = all[provider];
  if (!raw) return null;
  const until = Date.parse(raw);
  if (Number.isFinite(until) && until > this.now()) return until;
  delete all[provider];
  this.d.store.setJson('reviewProviderUnavailableUntil', all);
  return null;
}

  markReviewProviderUnavailable(provider: Provider, until: number) {
  const all = this.d.store.getJson<Partial<Record<Provider, string>>>('reviewProviderUnavailableUntil', {});
  all[provider] = new Date(until).toISOString();
  this.d.store.setJson('reviewProviderUnavailableUntil', all);
}

  async requestReview(runId: string, lead: AgentDTO, wid: string, focus: string | null,
  override: Provider | null, automatic: boolean): Promise<string> {
  const { store } = this.d;
  if (this.reviewing.has(wid)) fail(`A review request for ${wid} is already opening.`);
  this.reviewing.add(wid);
  try {
  const subject = store.agent(wid) ?? fail(`No worker "${wid}" in this run.`);
  if (subject.runId !== runId) fail(`No worker "${wid}" in this run.`);
  if (!subject.branch || !subject.worktreePath) fail(`${wid} is read-only and has no code to review.`);
  const worktreePath = subject.worktreePath!;
  const branch = subject.branch!;
  if (subject.status !== 'reported') fail(`${wid} must report_result before review (status: ${subject.status}).`);
  if (this.workerInFlight(wid)) fail(`${wid} is still busy; wait for it to finish before review.`);
  let active = store.latestReview(runId, wid);
  if (active && (active.status === 'pending' || active.status === 'running')) {
    const reviewer = active.reviewerAgent ? store.agent(active.reviewerAgent) : null;
    if (!reviewer || ['ended', 'error', 'interrupted'].includes(reviewer.status)) {
      store.decideReview(active.id, 'failed', null, []);
      store.addMessage(runId, null, lead.id, 'system', `Review round ${active.round} for ${wid} was marked failed because its reviewer is ${reviewer?.status ?? 'gone'}; opening a replacement round.`);
      active = store.latestReview(runId, wid);
    } else {
      fail(`Review round ${active.round} for ${wid} is already ${active.status}. Use end_agent ${active.reviewerAgent ?? 'reviewer'} to replace it.`);
    }
  }
  const desired = override ?? (subject.provider === 'claude' ? 'codex' : 'claude');
  if (!SUPPORTED_PROVIDERS.includes(desired)) fail(`Unsupported provider "${desired}".`);
  const quotaPaused = store.agents(runId).some((x) => x.provider === desired && x.status === 'paused');
  const unavailableUntil = this.providerUnavailableUntil(desired);
  const unavailable = unavailableUntil !== null || quotaPaused;
  const provider = unavailable ? subject.provider : desired;
  const fallbackUnavailable = this.providerUnavailableUntil(provider) !== null
    || store.agents(runId).some((x) => x.provider === provider && x.status === 'paused');
  if (fallbackUnavailable) fail(`Cannot start review: both ${desired} and fallback ${provider} are unavailable.`);
  const fallback = unavailable && provider !== desired
    ? ` The requested other provider (${desired}) is unavailable${unavailableUntil ? ` until ${formatUtc(unavailableUntil)}` : ''}, so review fell back to ${provider}.`
    : '';
  const used = this.slotHolders(runId);
  if (used.length >= MAX_WORKERS) fail(`Worker limit reached (${MAX_WORKERS}); merge or end a worker before requesting review.`);

  const round = (active?.round ?? 0) + 1;
  const reviewerId = this.uniqueId('reviewer', (x: string) => !!store.agent(x));
  await this.d.git.commitAll(worktreePath, `coagent: uncommitted work from ${subject.id} before review`);
  const snapshot = await this.d.git.mergeSnapshot(lead.cwd, worktreePath, branch);
  const task = reviewTask(subject, store.resultDetails(subject.id)?.details, round, snapshot, focus, worktreePath);
  store.transaction(() => {
    if (!this.runOpen(runId)) fail('This run has ended.');
    const current = store.agent(wid)!;
    if (current.status !== 'reported' || current.worktreePath !== worktreePath) fail(`${wid} changed state while review was opening.`);
    store.createAgent({ id: reviewerId, runId, role: 'reviewer', provider, cwd: lead.cwd, status: 'starting', task });
    const reviewId = store.addReview(runId, wid, round, reviewerId, provider, snapshot.workerHead, 'running');
    store.addEvent(runId, reviewerId, 'spawned', { by: lead.id, role: 'reviewer', provider, review: reviewId, subject: wid, round });
    store.addMessage(runId, lead.id, reviewerId, 'message', task);
  });
  this.deliver(reviewerId);
  return `${automatic ? 'Automatically requested' : 'Requested'} review round ${round} for ${wid} at ${snapshot.workerHead.slice(0, 10)}. `
    + `Spawned ${reviewerId} on ${provider}.${fallback}`;
  } finally {
    this.reviewing.delete(wid);
  }
}

  failActiveReviewer(reviewerId: string, reason: string): boolean {
  const { store } = this.d;
  const review = store.reviewForReviewer(reviewerId);
  if (!review || !store.decideReview(review.id, 'failed', null, [])) return false;
  const leadId = store.run(review.runId)!.leadAgentId;
  store.addMessage(review.runId, null, leadId, 'system',
    `Review round ${review.round} for ${review.subjectWorker} failed because ${reason}. Call request_review again.`);
  return true;
}

  consumePendingAutoReview(agent: AgentDTO, reason: string) {
  const key = `autoReviewPending:${agent.id}`;
  if (!this.d.store.getJson(key, false)) return;
  this.d.store.setJson(key, false);
  this.d.store.addMessage(agent.runId, null, this.d.store.run(agent.runId)!.leadAgentId, 'system',
    `Automatic review for ${agent.id} did not start because ${reason}. Request review manually after the worker is ready.`);
}

  autoEndReportedReadOnly(agentId: string) {
  const { store } = this.d;
  const worker = store.agent(agentId);
  if (!worker || !READONLY_ROLES.has(worker.role) || worker.status !== 'reported' || store.busy.has(worker.id)
    || this.detached.has(worker.id) || store.pendingCount(worker.id) > 0 || store.hasActiveReview(worker.id)) return;
  store.transaction(() => {
    const current = store.agent(agentId)!;
    if (current.status !== 'reported' || store.busy.has(current.id) || this.detached.has(current.id)
      || store.pendingCount(current.id) > 0 || store.hasActiveReview(current.id)) return;
    store.updateAgent(current.id, { status: 'ended' });
    store.addEvent(current.runId, current.id, 'agent_ended', { reason: 'auto', after: 'report' });
  });
}
}


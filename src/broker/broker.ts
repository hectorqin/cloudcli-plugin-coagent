import type { AgentDTO, Provider, RunDTO, ToolRequest, ToolResponse, TrustedCommandKind } from '../shared/protocol.js';
import { SUPPORTED_PROVIDERS } from '../shared/protocol.js';
import { PROVIDER_SPECS, providerSlashList, providerSpec } from '../shared/providers.js';
import type { CloudCli } from './cloudcli.js';
import type { GitOps } from './git.js';
import type { Prompts } from './prompts.js';
import type { Store } from './store.js';
import { budgetState, DEFAULT_QUOTA_BACKOFF_MINUTES, MAX_QUOTA_BACKOFF_MINUTES, reliableTokenTotal } from './quota.js';
import { createRuntimeState, type RuntimeState } from './runtime.js';
import { fail, isTestPath, pushActivity, ToolError } from './helpers.js';
import { StateService } from './state.js';
import { DeliveryService } from './delivery.js';
import { ReviewService } from './review.js';
import { MergeService } from './merge.js';
import { LifecycleService } from './lifecycle.js';
import { TurnService } from './turns.js';
import { ToolRouter } from './tool-router.js';
import { PullRequestService } from './pull-request.js';
import { generateRunReport } from './report.js';
import { WorktreeSetupService } from './worktree-setup.js';
import { ExternalOutboxService } from './external-outbox.js';

export { ToolError, isTestPath, pushActivity } from './helpers.js';
export { DISPATCH_LEASE_MS, DETACHED_CHECK_MS, ENDING_RETRY_MS, MAX_WORKERS, READONLY_ROLES } from './constants.js';
export type { FailedWorktree } from './constants.js';

export const DEFAULT_ROLE_PROVIDERS: Record<string, Provider> = {
  planner: 'claude', coder: 'claude', reviewer: 'codex', tester: 'claude',
};

export interface BrokerDeps {
  store: Store;
  cloudcli: CloudCli;
  git: GitOps;
  prompts: Prompts;
  setupInfo?: () => Record<string, string>;
  now?: () => number;
  log?: (...args: unknown[]) => void;
  pullRequests?: PullRequestService;
  worktreeSetup?: WorktreeSetupService;
}


export class Broker {
  private runtime: RuntimeState = createRuntimeState();
  private worktreeSetup: WorktreeSetupService;
  private externalOutbox: ExternalOutboxService;
  private stateService: StateService;
  private deliveryService: DeliveryService;
  private reviewService: ReviewService;
  private mergeService: MergeService;
  private lifecycleService: LifecycleService;
  private turnService: TurnService;
  private toolRouter: ToolRouter;
  private now: () => number;
  private log: (...args: unknown[]) => void;

  constructor(private d: BrokerDeps) {
    d.pullRequests ??= new PullRequestService();
    this.now = d.now ?? Date.now;
    this.log = d.log ?? (() => undefined);
    this.worktreeSetup = d.worktreeSetup ?? new WorktreeSetupService(d.store, d.git, { now: this.now });
    this.externalOutbox = new ExternalOutboxService(d.store, d.cloudcli, { now: this.now, log: this.log, onNotify: () => this.kick() });
    this.stateService = new StateService({
      ...d,
      pendingTrust: () => this.worktreeSetup.pendingTrustPrompts(),
      needsInputAgents: () => this.runtime.needsInput,
    });
    const base = { deps: d, runtime: this.runtime, now: this.now, log: this.log };
    this.deliveryService = new DeliveryService({
      ...base,
      checkDetached: () => this.checkDetached(), checkNeedsInput: () => this.turnService.checkNeedsInput(),
      tickExternalOutbox: () => this.externalOutbox.tick(),
      holdsSlot: (a, pending) => this.holdsSlot(a, pending),
      pausedWait: (a) => this.pausedWait(a), resume: (a) => this.resume(a), resumeDue: () => this.resumeDue(),
      retryStalledStops: () => this.retryStalledStops(), runOpen: (id) => this.runOpen(id),
      runTurn: (a, message, ids) => this.runTurn(a, message, ids), slotHolders: (id, except) => this.slotHolders(id, except),
      slotWait: (a) => this.slotWait(a), autoHandoffDue: () => this.autoHandoffDue(),
      providerTurnCapError: (run, provider, except) => this.providerTurnCapError(run, provider, except),
      tickAdhoc: () => this.lifecycleService.tickAdhoc(this.adhocIdleMinutes()),
    });
    this.reviewService = new ReviewService({
      ...base,
      deliver: (id) => this.deliver(id), runOpen: (id) => this.runOpen(id),
      slotHolders: (id, except) => this.slotHolders(id, except), uniqueId: (prefix, taken) => this.uniqueId(prefix, taken),
      workerInFlight: (id) => this.workerInFlight(id), providerCapError: (run, provider) => this.providerCapError(run, provider),
    });
    this.mergeService = new MergeService({
      ...base, kick: () => this.kick(), runOpen: (id) => this.runOpen(id),
      workerInFlight: (id) => this.workerInFlight(id), spawnDelegation: (id) => this.toolRouter.spawnDelegation(id),
      requestReview: (run, lead, worker, focus, provider, auto) => this.requestReview(run, lead, worker, focus, provider, auto),
    });
    this.lifecycleService = new LifecycleService({
      ...base,
      deliver: (id) => this.deliver(id), failActiveReviewer: (id, reason) => this.failActiveReviewer(id, reason),
      kick: () => this.kick(), queueMessage: (worker, from, body) => this.queueMessage(worker, from, body),
      quotaBackoffMinutes: () => this.quotaBackoffMinutes(), track: (promise) => this.track(promise),
      withLeadRepo: (lead, fn) => this.withLeadRepo(lead, fn),
      providerCapError: (run, provider) => this.providerCapError(run, provider),
      consumeBudgetSpawnAuthorization: (run) => this.consumeBudgetSpawnAuthorization(run),
    });
    this.turnService = new TurnService({
      ...base,
      autoEndReportedReadOnly: (id) => this.autoEndReportedReadOnly(id),
      consumePendingAutoReview: (agent, reason) => this.consumePendingAutoReview(agent, reason),
      finishStop: (id, data) => this.finishStop(id, data), kick: () => this.kick(),
      markReviewProviderUnavailable: (provider, until) => this.markReviewProviderUnavailable(provider, until),
      pause: (agent, hit, error, nudge) => this.pause(agent, hit, error, nudge), processing: (agent) => this.processing(agent),
      providerUnavailableUntil: (provider) => this.providerUnavailableUntil(provider),
      providerCapError: (run, provider) => this.providerCapError(run, provider),
      quotaBackoffMinutes: () => this.quotaBackoffMinutes(), checkBudgetWarning: (run) => this.checkBudgetWarning(run),
      requestReview: (run, lead, worker, focus, provider, auto) => this.requestReview(run, lead, worker, focus, provider, auto),
      reviewExemptForAgent: (lead, worker) => this.reviewExemptForAgent(lead, worker), sweepOrphans: () => this.sweepOrphans(),
    });
    this.toolRouter = new ToolRouter({
      ...base,
      autoEndReportedReadOnly: (id) => this.autoEndReportedReadOnly(id),
      decideGate: (id, approve, comment) => this.decideGate(id, approve, comment), deliver: (id) => this.deliver(id),
      endAgent: (id, remove, by, abort) => this.endAgent(id, remove, by, abort), endedRunAnswer: (req) => this.endedRunAnswer(req),
      handoffAgent: (run, lead, worker, provider, note, automatic, config) =>
        this.handoffAgent(run, lead, worker, provider, note, automatic, config),
      budgetSpawnGate: (run, lead) => this.budgetSpawnGate(run, lead),
      budgetSpawnBlocked: (run) => this.budgetSpawnBlocked(run),
      providerCapError: (run, provider) => this.providerCapError(run, provider),
      providerUnavailableUntil: (provider) => this.providerUnavailableUntil(provider),
      consumeBudgetSpawnAuthorization: (run) => this.consumeBudgetSpawnAuthorization(run),
      checkBudgetWarning: (run) => this.checkBudgetWarning(run),
      holdLease: (id) => this.holdLease(id), kick: () => this.kick(),
      queueMessage: (worker, from, body) => this.queueMessage(worker, from, body),
      requestReview: (run, lead, worker, focus, provider, auto) => this.requestReview(run, lead, worker, focus, provider, auto),
      reviewExemptForAgent: (lead, worker) => this.reviewExemptForAgent(lead, worker),
      reviewExemptForFiles: (role, files) => this.reviewExemptForFiles(role, files), roleProviders: () => this.roleProviders(),
      delegateDefaultProvider: () => this.delegateDefaultProvider(), adhocBudgetTokens: () => this.adhocBudgetTokens(),
      runOpen: (id) => this.runOpen(id), slotHolders: (id, except) => this.slotHolders(id, except),
      uniqueId: (prefix, taken) => this.uniqueId(prefix, taken),
      waitForAgents: (run, lead, args) => this.waitForAgents(run, lead, args),
      withLeadRepo: (lead, fn) => this.withLeadRepo(lead, fn), workerInFlight: (id) => this.workerInFlight(id),
      prStatus: (id) => this.mergeService.prStatus(id),
      newPhase: (run, lead, carry, finalizeOld, initialize) => this.lifecycleService.newPhase(run, lead, carry, finalizeOld, initialize),
      archiveRun: (id, archived, by) => this.archiveRun(id, archived, by),
      runReport: (id, persist, regenerate) => this.runReport(id, persist, regenerate),
      canManageRun: (run, agent) => this.canManageRun(run, agent),
      provisionWorktree: (input) => this.worktreeSetup.provisionWorktree(input),
      runVerifyCommand: (input) => this.worktreeSetup.runVerifyCommand(input),
      externalOutbox: this.externalOutbox,
    });
  }

  private holdLease(...args: Parameters<DeliveryService['holdLease']>): ReturnType<DeliveryService['holdLease']> { return this.deliveryService.holdLease(...args); }
  private leased(...args: Parameters<DeliveryService['leased']>): ReturnType<DeliveryService['leased']> { return this.deliveryService.leased(...args); }
  private queueMessage(...args: Parameters<DeliveryService['queueMessage']>): ReturnType<DeliveryService['queueMessage']> { return this.deliveryService.queueMessage(...args); }
  kick(...args: Parameters<DeliveryService['kick']>): ReturnType<DeliveryService['kick']> { return this.deliveryService.kick(...args); }
  tick(...args: Parameters<DeliveryService['tick']>): ReturnType<DeliveryService['tick']> { return this.deliveryService.tick(...args); }
  private deliver(...args: Parameters<DeliveryService['deliver']>): ReturnType<DeliveryService['deliver']> { return this.deliveryService.deliver(...args); }
  private sweepOrphans(...args: Parameters<DeliveryService['sweepOrphans']>): ReturnType<DeliveryService['sweepOrphans']> { return this.deliveryService.sweepOrphans(...args); }
  private waitForAgents(...args: Parameters<DeliveryService['waitForAgents']>): ReturnType<DeliveryService['waitForAgents']> { return this.deliveryService.waitForAgents(...args); }
  settle(...args: Parameters<DeliveryService['settle']>): ReturnType<DeliveryService['settle']> { return this.deliveryService.settle(...args); }
  private track(...args: Parameters<DeliveryService['track']>): ReturnType<DeliveryService['track']> { return this.deliveryService.track(...args); }
  reviewExemptRoles(...args: Parameters<ReviewService['reviewExemptRoles']>): ReturnType<ReviewService['reviewExemptRoles']> { return this.reviewService.reviewExemptRoles(...args); }
  setReviewExemptRoles(...args: Parameters<ReviewService['setReviewExemptRoles']>): ReturnType<ReviewService['setReviewExemptRoles']> { return this.reviewService.setReviewExemptRoles(...args); }
  private reviewExemptForFiles(...args: Parameters<ReviewService['reviewExemptForFiles']>): ReturnType<ReviewService['reviewExemptForFiles']> { return this.reviewService.reviewExemptForFiles(...args); }
  private reviewExemptForAgent(...args: Parameters<ReviewService['reviewExemptForAgent']>): ReturnType<ReviewService['reviewExemptForAgent']> { return this.reviewService.reviewExemptForAgent(...args); }
  private providerUnavailableUntil(...args: Parameters<ReviewService['providerUnavailableUntil']>): ReturnType<ReviewService['providerUnavailableUntil']> { return this.reviewService.providerUnavailableUntil(...args); }
  private markReviewProviderUnavailable(...args: Parameters<ReviewService['markReviewProviderUnavailable']>): ReturnType<ReviewService['markReviewProviderUnavailable']> { return this.reviewService.markReviewProviderUnavailable(...args); }
  private requestReview(...args: Parameters<ReviewService['requestReview']>): ReturnType<ReviewService['requestReview']> { return this.reviewService.requestReview(...args); }
  private failActiveReviewer(...args: Parameters<ReviewService['failActiveReviewer']>): ReturnType<ReviewService['failActiveReviewer']> { return this.reviewService.failActiveReviewer(...args); }
  private consumePendingAutoReview(...args: Parameters<ReviewService['consumePendingAutoReview']>): ReturnType<ReviewService['consumePendingAutoReview']> { return this.reviewService.consumePendingAutoReview(...args); }
  private autoEndReportedReadOnly(...args: Parameters<ReviewService['autoEndReportedReadOnly']>): ReturnType<ReviewService['autoEndReportedReadOnly']> { return this.reviewService.autoEndReportedReadOnly(...args); }
  decideGate(...args: Parameters<MergeService['decideGate']>): ReturnType<MergeService['decideGate']> { return this.mergeService.decideGate(...args); }
  gateDiff(...args: Parameters<MergeService['gateDiff']>): ReturnType<MergeService['gateDiff']> { return this.mergeService.gateDiff(...args); }
  sendGateToReview(...args: Parameters<MergeService['sendGateToReview']>): ReturnType<MergeService['sendGateToReview']> { return this.mergeService.sendGateToReview(...args); }
  requestGateChanges(...args: Parameters<MergeService['requestGateChanges']>): ReturnType<MergeService['requestGateChanges']> { return this.mergeService.requestGateChanges(...args); }
  prStatus(...args: Parameters<MergeService['prStatus']>): ReturnType<MergeService['prStatus']> { return this.mergeService.prStatus(...args); }
  private withLeadRepo<T>(lead: AgentDTO, fn: () => Promise<T>): Promise<T> { return this.mergeService.withLeadRepo(lead, fn); }
  deleteMergedBranches(...args: Parameters<MergeService['deleteMergedBranches']>): ReturnType<MergeService['deleteMergedBranches']> { return this.mergeService.deleteMergedBranches(...args); }
  userMessage(...args: Parameters<LifecycleService['userMessage']>): ReturnType<LifecycleService['userMessage']> { return this.lifecycleService.userMessage(...args); }
  private workerInFlight(...args: Parameters<LifecycleService['workerInFlight']>): ReturnType<LifecycleService['workerInFlight']> { return this.lifecycleService.workerInFlight(...args); }
  private holdsSlot(...args: Parameters<LifecycleService['holdsSlot']>): ReturnType<LifecycleService['holdsSlot']> { return this.lifecycleService.holdsSlot(...args); }
  private slotHolders(...args: Parameters<LifecycleService['slotHolders']>): ReturnType<LifecycleService['slotHolders']> { return this.lifecycleService.slotHolders(...args); }
  private slotWait(...args: Parameters<LifecycleService['slotWait']>): ReturnType<LifecycleService['slotWait']> { return this.lifecycleService.slotWait(...args); }
  private resume(...args: Parameters<LifecycleService['resume']>): ReturnType<LifecycleService['resume']> { return this.lifecycleService.resume(...args); }
  private pausedWait(...args: Parameters<LifecycleService['pausedWait']>): ReturnType<LifecycleService['pausedWait']> { return this.lifecycleService.pausedWait(...args); }
  private pause(...args: Parameters<LifecycleService['pause']>): ReturnType<LifecycleService['pause']> { return this.lifecycleService.pause(...args); }
  resumeWorker(...args: Parameters<LifecycleService['resumeWorker']>): ReturnType<LifecycleService['resumeWorker']> { return this.lifecycleService.resumeWorker(...args); }
  cancelAutoResume(...args: Parameters<LifecycleService['cancelAutoResume']>): ReturnType<LifecycleService['cancelAutoResume']> { return this.lifecycleService.cancelAutoResume(...args); }
  private resumeDue(...args: Parameters<LifecycleService['resumeDue']>): ReturnType<LifecycleService['resumeDue']> { return this.lifecycleService.resumeDue(...args); }
  private autoHandoffDue(...args: Parameters<LifecycleService['autoHandoffDue']>): ReturnType<LifecycleService['autoHandoffDue']> { return this.lifecycleService.autoHandoffDue(...args); }
  endAgent(...args: Parameters<LifecycleService['endAgent']>): ReturnType<LifecycleService['endAgent']> { return this.lifecycleService.endAgent(...args); }
  abortAgent(...args: Parameters<LifecycleService['abortAgent']>): ReturnType<LifecycleService['abortAgent']> { return this.lifecycleService.abortAgent(...args); }
  private handoffAgent(...args: Parameters<LifecycleService['handoffAgent']>): ReturnType<LifecycleService['handoffAgent']> { return this.lifecycleService.handoffAgent(...args); }
  private removeAgentWorktree(...args: Parameters<LifecycleService['removeAgentWorktree']>): ReturnType<LifecycleService['removeAgentWorktree']> { return this.lifecycleService.removeAgentWorktree(...args); }
  private processing(...args: Parameters<LifecycleService['processing']>): ReturnType<LifecycleService['processing']> { return this.lifecycleService.processing(...args); }
  private uniqueId(...args: Parameters<LifecycleService['uniqueId']>): ReturnType<LifecycleService['uniqueId']> { return this.lifecycleService.uniqueId(...args); }
  endRun(...args: Parameters<LifecycleService['endRun']>): ReturnType<LifecycleService['endRun']> { return this.lifecycleService.endRun(...args); }
  private newPhase(...args: Parameters<LifecycleService['newPhase']>): ReturnType<LifecycleService['newPhase']> { return this.lifecycleService.newPhase(...args); }
  private finishStop(...args: Parameters<LifecycleService['finishStop']>): ReturnType<LifecycleService['finishStop']> { return this.lifecycleService.finishStop(...args); }
  private retryStalledStops(...args: Parameters<LifecycleService['retryStalledStops']>): ReturnType<LifecycleService['retryStalledStops']> { return this.lifecycleService.retryStalledStops(...args); }
  private runOpen(...args: Parameters<LifecycleService['runOpen']>): ReturnType<LifecycleService['runOpen']> { return this.lifecycleService.runOpen(...args); }
  private stopRun(...args: Parameters<LifecycleService['stopRun']>): ReturnType<LifecycleService['stopRun']> { return this.lifecycleService.stopRun(...args); }
  private removeRunWorktrees(...args: Parameters<LifecycleService['removeRunWorktrees']>): ReturnType<LifecycleService['removeRunWorktrees']> { return this.lifecycleService.removeRunWorktrees(...args); }
  private stillWorking(...args: Parameters<LifecycleService['stillWorking']>): ReturnType<LifecycleService['stillWorking']> { return this.lifecycleService.stillWorking(...args); }
  private endedRunAnswer(...args: Parameters<LifecycleService['endedRunAnswer']>): ReturnType<LifecycleService['endedRunAnswer']> { return this.lifecycleService.endedRunAnswer(...args); }
  recordWorkspaceEvent(...args: Parameters<LifecycleService['recordWorkspaceEvent']>): ReturnType<LifecycleService['recordWorkspaceEvent']> { return this.lifecycleService.recordWorkspaceEvent(...args); }
  async recover(...args: Parameters<TurnService['recover']>): ReturnType<TurnService['recover']> {
    const result = await this.turnService.recover(...args);
    for (const request of this.d.store.delegationRequestsForRecovery()) {
      if (request.status === 'budget_pending' && request.gateStatus === 'approved') {
        await this.toolRouter.spawnDelegation(request.requestId);
        continue;
      }
      if ((request.status === 'spawning' || request.status === 'created') && !request.agentId) {
        this.d.store.updateDelegationRequest(request.requestId, 'failed', { error: 'broker restarted while delegation was spawning' });
        this.d.store.addMessage(request.runId, null, request.leadAgentId, 'system',
          `Delegation ${request.requestId} failed because the broker restarted while it was spawning; retry with a new request_id.`);
      }
    }
    return result;
  }
  private checkDetached(...args: Parameters<TurnService['checkDetached']>): ReturnType<TurnService['checkDetached']> { return this.turnService.checkDetached(...args); }
  private parentSessionFor(...args: Parameters<TurnService['parentSessionFor']>): ReturnType<TurnService['parentSessionFor']> { return this.turnService.parentSessionFor(...args); }
  private runTurn(...args: Parameters<TurnService['runTurn']>): ReturnType<TurnService['runTurn']> { return this.turnService.runTurn(...args); }
  handleTool(req: ToolRequest): Promise<ToolResponse> { return this.toolRouter.handleTool(req); }

  runReport(runId: string, persist = false, regenerate = false): string {
    const existing = this.d.store.runReport(runId);
    if (existing && !regenerate) return existing;
    const report = generateRunReport(this.d.store, runId);
    if (persist) this.d.store.saveRunReport(runId, report);
    return report;
  }
  canManageRun(runId: string, agentId: string): boolean {
    return this.d.store.canManageRun(runId, agentId);
  }
  trustCommand(repoKey: string, kind: TrustedCommandKind, commandHash: string, command: string) {
    this.worktreeSetup.trustCommand(repoKey, kind, commandHash, command);
    return { ok: true, trustedCommands: this.d.store.listTrustedCommands(), pendingTrust: this.worktreeSetup.pendingTrustPrompts() };
  }
  dismissTrustPrompt(repoKey: string, kind: TrustedCommandKind, commandHash: string) {
    const removed = this.worktreeSetup.dismissTrustPrompt(repoKey, kind, commandHash);
    return { ok: true, removed, pendingTrust: this.worktreeSetup.pendingTrustPrompts() };
  }
  revokeTrustedCommand(repoKey: string, kind: TrustedCommandKind, commandHash: string) {
    const removed = this.worktreeSetup.revokeTrustedCommand(repoKey, kind, commandHash);
    return { ok: true, removed, trustedCommands: this.d.store.listTrustedCommands() };
  }
  async deleteMergedBranchesForActor(runId: string, agentId: string) {
    const run = this.d.store.run(runId) ?? fail(`No run ${runId}`);
    if (!this.canManageRun(run.id, agentId)) fail(`Only the lead of run ${run.id} or its phase chain can delete run branches.`, 403);
    return this.mergeService.deleteMergedBranches(run.id, run.leadAgentId);
  }
  async archiveRun(runId: string, archived = true, byAgentId?: string) {
    const run = this.d.store.run(runId) ?? fail(`No run ${runId}`);
    if (!byAgentId || !this.canManageRun(run.id, byAgentId)) fail(`Only the lead of run ${run.id} or its phase chain can archive it.`, 403);
    if (run.status !== 'ended') fail('Only an ended run can be archived.', 409);
    if (!archived) { this.d.store.setRunArchived(run.id, false); return { archived: false, report: this.runReport(run.id) }; }
    const lead = this.d.store.agent(run.leadAgentId)!;
    const cleanup: string[] = [];
    await this.withLeadRepo(lead, async () => {
      for (const snapshot of this.d.store.agents(run.id).filter((agent) => agent.status === 'merged' && agent.worktreePath)) {
        const worker = this.d.store.agent(snapshot.id);
        if (!worker || worker.status !== 'merged' || worker.worktreePath !== snapshot.worktreePath) continue;
        cleanup.push((await this.lifecycleService.removeAgentWorktree(worker, lead)).trim());
      }
    });
    const branches = await this.mergeService.deleteMergedBranches(run.id, run.leadAgentId);
    // A phase transition freezes the parent report before carried agents move to the child run. Preserve that
    // complete membership snapshot; ordinary ended runs are generated here on first archive.
    const report = this.runReport(run.id, false);
    this.d.store.transaction(() => { this.d.store.saveRunReport(run.id, report); this.d.store.setRunArchived(run.id, true); });
    return { archived: true, report, cleanup, branches };
  }

  // ── settings ──────────────────────────────────────────────────────
  roleProviders(): Record<string, Provider> {
    return { ...DEFAULT_ROLE_PROVIDERS, ...this.d.store.getJson<Record<string, Provider>>('roleProviders', {}) };
  }
  setRoleProviders(map: Record<string, string>) {
    for (const [role, p] of Object.entries(map)) {
      if (!SUPPORTED_PROVIDERS.includes(p as Provider)) fail(`unsupported provider "${p}" for role "${role}"`);
    }
    this.d.store.setJson('roleProviders', map);
  }
  adhocIdleMinutes(): number {
    const value = this.d.store.getJson<unknown>('adhocIdleMinutes', 120);
    return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 120;
  }
  setAdhocIdleMinutes(value: unknown) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) fail('adhocIdleMinutes must be a positive integer');
    this.d.store.setJson('adhocIdleMinutes', value);
  }
  adhocBudgetTokens(): number | null {
    const value = this.d.store.getJson<unknown>('adhocBudgetTokens', null);
    return value === null || (typeof value === 'number' && Number.isInteger(value) && value > 0) ? value : null;
  }
  setAdhocBudgetTokens(value: unknown) {
    if (value !== null && (typeof value !== 'number' || !Number.isInteger(value) || value <= 0)) fail('adhocBudgetTokens must be a positive integer or null');
    this.d.store.setJson('adhocBudgetTokens', value);
  }
  delegateDefaultProvider(): Provider | null {
    const value = this.d.store.getJson<unknown>('delegateDefaultProvider', null);
    return value === null || SUPPORTED_PROVIDERS.includes(value as Provider) ? value as Provider | null : null;
  }
  setDelegateDefaultProvider(value: unknown) {
    if (value !== null && !SUPPORTED_PROVIDERS.includes(value as Provider)) fail(`delegateDefaultProvider must be null or ${providerSlashList()}`);
    this.d.store.setJson('delegateDefaultProvider', value);
  }
  /** Wait before auto-resuming a worker paused by a quota error whose text gives no reset time. */
  quotaBackoffMinutes(): number {
    const v = this.d.store.getJson<unknown>('quotaBackoffMinutes', DEFAULT_QUOTA_BACKOFF_MINUTES);
    // Clamped like a parsed reset time, whatever the stored value is.
    return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(v, MAX_QUOTA_BACKOFF_MINUTES) : DEFAULT_QUOTA_BACKOFF_MINUTES;
  }
  setQuotaBackoffMinutes(v: unknown) {
    if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0 || v > MAX_QUOTA_BACKOFF_MINUTES) {
      fail(`quotaBackoffMinutes must be a number of minutes (> 0, at most ${MAX_QUOTA_BACKOFF_MINUTES})`);
    }
    this.d.store.setJson('quotaBackoffMinutes', v);
  }
  providerCaps(): Partial<Record<Provider, number>> {
    let env: unknown = {};
    try { env = JSON.parse(process.env.COAGENT_PROVIDER_CAPS ?? '{}'); } catch { /* invalid env is ignored */ }
    const defaults = Object.fromEntries(PROVIDER_SPECS.flatMap((spec) => spec.defaultCap === undefined ? [] : [[spec.id, spec.defaultCap]]));
    const raw = { ...defaults, ...(env && typeof env === 'object' ? env : {}),
      ...this.d.store.getJson<Record<string, unknown>>('providerCaps', {}) } as Record<string, unknown>;
    return Object.fromEntries(SUPPORTED_PROVIDERS.flatMap((p) => {
      const v = raw[p]; return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? [[p, v]] : [];
    })) as Partial<Record<Provider, number>>;
  }
  setProviderCaps(value: unknown) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('providerCaps must be an object');
    const caps: Partial<Record<Provider, number>> = {};
    for (const [p, v] of Object.entries(value as Record<string, unknown>)) {
      if (!SUPPORTED_PROVIDERS.includes(p as Provider) || typeof v !== 'number' || !Number.isInteger(v) || v < 0) {
        fail(`providerCaps entries must be ${providerSlashList()} non-negative integers`);
      }
      caps[p as Provider] = Number(v);
    }
    this.d.store.setJson('providerCaps', caps);
  }
  effectiveProviderCap(runId: string, provider: Provider): number | null {
    const run = this.d.store.run(runId)!;
    return run.providerCaps?.[provider] ?? this.providerCaps()[provider] ?? null;
  }
  providersEnabled(): Record<Provider, boolean> {
    const stored = this.d.store.getJson<Partial<Record<Provider, boolean>>>('providersEnabled', {});
    return Object.fromEntries(SUPPORTED_PROVIDERS.map((provider) => [provider, stored[provider] !== false])) as Record<Provider, boolean>;
  }
  setProvidersEnabled(value: unknown) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('providersEnabled must be an object');
    const next = this.providersEnabled();
    for (const [provider, enabled] of Object.entries(value as Record<string, unknown>)) {
      if (!SUPPORTED_PROVIDERS.includes(provider as Provider) || typeof enabled !== 'boolean') {
        fail(`providersEnabled entries must be ${providerSlashList()} booleans`);
      }
      next[provider as Provider] = enabled as boolean;
    }
    this.d.store.setJson('providersEnabled', next);
  }
  providerInUse(runId: string, provider: Provider, except?: string): AgentDTO[] {
    return this.providerWorkersMatching(runId, provider, except,
      (agent) => !!agent.busy || this.runtime.detached.has(agent.id) || agent.status === 'starting' || agent.status === 'running');
  }
  private providerWorkersMatching(runId: string, provider: Provider, except: string | undefined,
    active: (agent: AgentDTO) => boolean): AgentDTO[] {
    return this.d.store.agents(runId).filter((agent) => agent.role !== 'lead' && agent.provider === provider
      && agent.id !== except && active(agent));
  }
  private providerCapMessage(runId: string, provider: Provider, except: string | undefined,
    active: (agent: AgentDTO) => boolean, unit: string): string | null {
    const cap = this.effectiveProviderCap(runId, provider);
    const used = this.providerWorkersMatching(runId, provider, except, active);
    if (cap === null || used.length < cap) return null;
    // A provider with a default cap is meant to run one at a time (e.g. ToS limits): wait, do not switch.
    if (providerSpec(provider).defaultCap !== undefined && unit === 'working') {
      return `${provider} concurrency cap reached (${used.length}/${cap} working). Call wait_for_agents first, then retry; requests are not queued.`;
    }
    return `${provider} concurrency cap reached (${used.length}/${cap} ${unit}). Wait for a ${provider} ${unit === 'working' ? 'worker' : 'turn'} to finish or use another available provider${unit === 'working' ? '; paused workers do not count' : ''}.`;
  }
  providerCapError(runId: string, provider: Provider, except?: string): string | null {
    if (!this.providersEnabled()[provider]) return `Provider "${provider}" is disabled in CoAgent settings. Enable it before spawn_agent or handoff_agent.`;
    return this.providerCapMessage(runId, provider, except,
      (agent) => !!agent.busy || this.runtime.detached.has(agent.id) || agent.status === 'starting' || agent.status === 'running', 'working');
  }
  providerTurnCapError(runId: string, provider: Provider, except?: string): string | null {
    return this.providerCapMessage(runId, provider, except,
      (agent) => !!agent.busy || this.runtime.dispatches.has(agent.id) || this.runtime.detached.has(agent.id) || agent.status === 'running',
      'turns working');
  }
  private budgetSpawnGate(runId: string, leadId: string): Omit<ToolResponse, 'ok'> | null {
    const blocked = this.budgetSpawnBlocked(runId);
    if (!blocked) return null;
    const { used, limit } = blocked;
    let gate = this.d.store.pendingUnboundBudgetGate(runId);
    if (!gate) {
      const payload = `Budget exceeded (${used}/${limit}). Allow this spawn?`;
      const id = this.d.store.addGate(runId, 'budget', leadId, null, payload);
      this.d.store.addEvent(runId, leadId, 'gate_opened', { gate: id, kind: 'budget', used, limit });
      gate = this.d.store.gate(id)!;
    }
    return { text: `Budget exceeded (${used}/${limit}). Spawn requires user approval (gate #${gate.id}).`,
      gate: { id: gate.id, kind: 'budget', title: 'Allow one spawn over budget?', body: gate.payload } };
  }
  private budgetSpawnBlocked(runId: string): { used: number; limit: number } | null {
    const run = this.d.store.run(runId)!;
    const used = reliableTokenTotal(run.usage);
    if (budgetState(used, run.budgetTokens ?? null) !== 'exceeded' || this.d.store.hasBudgetSpawnOverride(runId)) return null;
    return { used: used ?? 0, limit: run.budgetTokens! };
  }
  /** Called inside the create-agent transaction, so any later failure rolls the one-shot approval back. */
  private consumeBudgetSpawnAuthorization(runId: string) {
    const run = this.d.store.run(runId)!;
    if (budgetState(reliableTokenTotal(run.usage), run.budgetTokens ?? null) !== 'exceeded') return;
    if (!this.d.store.consumeBudgetSpawnOverride(runId)) fail('Budget approval is no longer available; retry to open a new budget gate.', 409);
  }
  checkBudgetWarning(runId: string) {
    const run = this.d.store.run(runId)!;
    const used = reliableTokenTotal(run.usage);
    if (!['warning', 'exceeded'].includes(budgetState(used, run.budgetTokens ?? null)) || run.budgetWarned) return;
    let warned = false;
    this.d.store.transaction(() => {
      if (!this.d.store.markBudgetWarned(runId)) return;
      warned = true;
      this.d.store.addEvent(runId, null, 'budget_warning', { used, limit: run.budgetTokens });
      this.d.store.addMessage(runId, null, run.leadAgentId, 'system',
        `Token budget warning: ${used}/${run.budgetTokens} reliable tokens used (80% threshold). `
        + 'This counts summed Codex/Antigravity per-turn input + output tokens; Claude context snapshots are excluded.');
    });
    if (warned) this.deliveryService.kick();
  }


  // ── state for the tab ─────────────────────────────────────────────
  state(...args: Parameters<StateService['state']>): ReturnType<StateService['state']> {
    const state = this.stateService.state(...args);
    state.setup.providersEnabled = this.providersEnabled();
    state.setup.adhocIdleMinutes = this.adhocIdleMinutes();
    state.setup.adhocBudgetTokens = this.adhocBudgetTokens();
    state.setup.delegateDefaultProvider = this.delegateDefaultProvider();
    const globalCaps = this.providerCaps();
    const effective = <T extends RunDTO>(run: T): T => ({ ...run,
      providerCaps: { ...globalCaps, ...(run.providerCaps ?? {}) } });
    state.runs = state.runs.map(effective);
    if (state.current) state.current.run = effective(state.current.run);
    if (state.revision) state.revision = `${state.revision}.${JSON.stringify(globalCaps)}.${JSON.stringify(this.providersEnabled())}`
      + `.${this.adhocIdleMinutes()}.${String(this.adhocBudgetTokens())}.${String(this.delegateDefaultProvider())}`;
    return state;
  }
  stateVersion(...args: Parameters<StateService['stateVersion']>): ReturnType<StateService['stateVersion']> {
    const version = this.stateService.stateVersion(...args);
    return version.revision ? { ...version,
      revision: `${version.revision}.${JSON.stringify(this.providerCaps())}.${JSON.stringify(this.providersEnabled())}`
        + `.${this.adhocIdleMinutes()}.${String(this.adhocBudgetTokens())}.${String(this.delegateDefaultProvider())}` } : version;
  }
  detail(...args: Parameters<StateService['detail']>): ReturnType<StateService['detail']> { return this.stateService.detail(...args); }
}

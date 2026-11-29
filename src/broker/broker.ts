import type { AgentDTO, Provider, ToolRequest, ToolResponse } from '../shared/protocol.js';
import { SUPPORTED_PROVIDERS } from '../shared/protocol.js';
import type { CloudCli } from './cloudcli.js';
import type { GitOps } from './git.js';
import type { Prompts } from './prompts.js';
import type { Store } from './store.js';
import { DEFAULT_QUOTA_BACKOFF_MINUTES, MAX_QUOTA_BACKOFF_MINUTES } from './quota.js';
import { createRuntimeState, type RuntimeState } from './runtime.js';
import { fail, isTestPath, pushActivity, ToolError } from './helpers.js';
import { StateService } from './state.js';
import { DeliveryService } from './delivery.js';
import { ReviewService } from './review.js';
import { MergeService } from './merge.js';
import { LifecycleService } from './lifecycle.js';
import { TurnService } from './turns.js';
import { ToolRouter } from './tool-router.js';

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
}


export class Broker {
  private runtime: RuntimeState = createRuntimeState();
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
    this.now = d.now ?? Date.now;
    this.log = d.log ?? (() => undefined);
    this.stateService = new StateService(d);
    const base = { deps: d, runtime: this.runtime, now: this.now, log: this.log };
    this.deliveryService = new DeliveryService({
      ...base,
      checkDetached: () => this.checkDetached(), holdsSlot: (a, pending) => this.holdsSlot(a, pending),
      pausedWait: (a) => this.pausedWait(a), resume: (a) => this.resume(a), resumeDue: () => this.resumeDue(),
      retryStalledStops: () => this.retryStalledStops(), runOpen: (id) => this.runOpen(id),
      runTurn: (a, message, ids) => this.runTurn(a, message, ids), slotHolders: (id, except) => this.slotHolders(id, except),
      slotWait: (a) => this.slotWait(a),
    });
    this.reviewService = new ReviewService({
      ...base,
      deliver: (id) => this.deliver(id), runOpen: (id) => this.runOpen(id),
      slotHolders: (id, except) => this.slotHolders(id, except), uniqueId: (prefix, taken) => this.uniqueId(prefix, taken),
      workerInFlight: (id) => this.workerInFlight(id),
    });
    this.mergeService = new MergeService({
      ...base, kick: () => this.kick(), runOpen: (id) => this.runOpen(id),
      workerInFlight: (id) => this.workerInFlight(id)
    });
    this.lifecycleService = new LifecycleService({
      ...base,
      deliver: (id) => this.deliver(id), failActiveReviewer: (id, reason) => this.failActiveReviewer(id, reason),
      kick: () => this.kick(), queueMessage: (worker, from, body) => this.queueMessage(worker, from, body),
      quotaBackoffMinutes: () => this.quotaBackoffMinutes(), track: (promise) => this.track(promise),
      withLeadRepo: (lead, fn) => this.withLeadRepo(lead, fn),
    });
    this.turnService = new TurnService({
      ...base,
      autoEndReportedReadOnly: (id) => this.autoEndReportedReadOnly(id),
      consumePendingAutoReview: (agent, reason) => this.consumePendingAutoReview(agent, reason),
      finishStop: (id, data) => this.finishStop(id, data), kick: () => this.kick(),
      markReviewProviderUnavailable: (provider, until) => this.markReviewProviderUnavailable(provider, until),
      pause: (agent, hit, error, nudge) => this.pause(agent, hit, error, nudge), processing: (agent) => this.processing(agent),
      providerUnavailableUntil: (provider) => this.providerUnavailableUntil(provider),
      quotaBackoffMinutes: () => this.quotaBackoffMinutes(),
      requestReview: (run, lead, worker, focus, provider, auto) => this.requestReview(run, lead, worker, focus, provider, auto),
      reviewExemptForAgent: (lead, worker) => this.reviewExemptForAgent(lead, worker), sweepOrphans: () => this.sweepOrphans(),
    });
    this.toolRouter = new ToolRouter({
      ...base,
      autoEndReportedReadOnly: (id) => this.autoEndReportedReadOnly(id),
      decideGate: (id, approve, comment) => this.decideGate(id, approve, comment), deliver: (id) => this.deliver(id),
      endAgent: (id, remove, by) => this.endAgent(id, remove, by), endedRunAnswer: (req) => this.endedRunAnswer(req),
      handoffAgent: (run, lead, worker, provider, note) => this.handoffAgent(run, lead, worker, provider, note),
      holdLease: (id) => this.holdLease(id), kick: () => this.kick(),
      queueMessage: (worker, from, body) => this.queueMessage(worker, from, body),
      requestReview: (run, lead, worker, focus, provider, auto) => this.requestReview(run, lead, worker, focus, provider, auto),
      reviewExemptForAgent: (lead, worker) => this.reviewExemptForAgent(lead, worker),
      reviewExemptForFiles: (role, files) => this.reviewExemptForFiles(role, files), roleProviders: () => this.roleProviders(),
      runOpen: (id) => this.runOpen(id), slotHolders: (id, except) => this.slotHolders(id, except),
      uniqueId: (prefix, taken) => this.uniqueId(prefix, taken),
      waitForAgents: (run, lead, args) => this.waitForAgents(run, lead, args),
      withLeadRepo: (lead, fn) => this.withLeadRepo(lead, fn), workerInFlight: (id) => this.workerInFlight(id),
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
  endAgent(...args: Parameters<LifecycleService['endAgent']>): ReturnType<LifecycleService['endAgent']> { return this.lifecycleService.endAgent(...args); }
  private handoffAgent(...args: Parameters<LifecycleService['handoffAgent']>): ReturnType<LifecycleService['handoffAgent']> { return this.lifecycleService.handoffAgent(...args); }
  private removeAgentWorktree(...args: Parameters<LifecycleService['removeAgentWorktree']>): ReturnType<LifecycleService['removeAgentWorktree']> { return this.lifecycleService.removeAgentWorktree(...args); }
  private processing(...args: Parameters<LifecycleService['processing']>): ReturnType<LifecycleService['processing']> { return this.lifecycleService.processing(...args); }
  private uniqueId(...args: Parameters<LifecycleService['uniqueId']>): ReturnType<LifecycleService['uniqueId']> { return this.lifecycleService.uniqueId(...args); }
  endRun(...args: Parameters<LifecycleService['endRun']>): ReturnType<LifecycleService['endRun']> { return this.lifecycleService.endRun(...args); }
  private finishStop(...args: Parameters<LifecycleService['finishStop']>): ReturnType<LifecycleService['finishStop']> { return this.lifecycleService.finishStop(...args); }
  private retryStalledStops(...args: Parameters<LifecycleService['retryStalledStops']>): ReturnType<LifecycleService['retryStalledStops']> { return this.lifecycleService.retryStalledStops(...args); }
  private runOpen(...args: Parameters<LifecycleService['runOpen']>): ReturnType<LifecycleService['runOpen']> { return this.lifecycleService.runOpen(...args); }
  private stopRun(...args: Parameters<LifecycleService['stopRun']>): ReturnType<LifecycleService['stopRun']> { return this.lifecycleService.stopRun(...args); }
  private removeRunWorktrees(...args: Parameters<LifecycleService['removeRunWorktrees']>): ReturnType<LifecycleService['removeRunWorktrees']> { return this.lifecycleService.removeRunWorktrees(...args); }
  private stillWorking(...args: Parameters<LifecycleService['stillWorking']>): ReturnType<LifecycleService['stillWorking']> { return this.lifecycleService.stillWorking(...args); }
  private endedRunAnswer(...args: Parameters<LifecycleService['endedRunAnswer']>): ReturnType<LifecycleService['endedRunAnswer']> { return this.lifecycleService.endedRunAnswer(...args); }
  recordWorkspaceEvent(...args: Parameters<LifecycleService['recordWorkspaceEvent']>): ReturnType<LifecycleService['recordWorkspaceEvent']> { return this.lifecycleService.recordWorkspaceEvent(...args); }
  recover(...args: Parameters<TurnService['recover']>): ReturnType<TurnService['recover']> { return this.turnService.recover(...args); }
  private checkDetached(...args: Parameters<TurnService['checkDetached']>): ReturnType<TurnService['checkDetached']> { return this.turnService.checkDetached(...args); }
  private parentSessionFor(...args: Parameters<TurnService['parentSessionFor']>): ReturnType<TurnService['parentSessionFor']> { return this.turnService.parentSessionFor(...args); }
  private runTurn(...args: Parameters<TurnService['runTurn']>): ReturnType<TurnService['runTurn']> { return this.turnService.runTurn(...args); }
  handleTool(req: ToolRequest): Promise<ToolResponse> { return this.toolRouter.handleTool(req); }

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
  /**
   * Tester exemption: every changed path, including a rename's source, must be a test file. Directories are anchored
   * at the repo root (`test/`, `tests/`, `__tests__/`); `*.test.*` / `*.spec.*` match at any depth. Renames count both
   * sides so `git mv src/x.ts test/x.ts` cannot move production code past review.
   */
  /**
   * Auto-review's exemption check. It reads the committed branch only, so uncommitted work makes the tester
   * non-exempt (conservative); request_merge recomputes the exemption from the locked snapshot taken after commitAll.
   */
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


  // ── state for the tab ─────────────────────────────────────────────
  state(...args: Parameters<StateService['state']>): ReturnType<StateService['state']> { return this.stateService.state(...args); }
  stateVersion(...args: Parameters<StateService['stateVersion']>): ReturnType<StateService['stateVersion']> { return this.stateService.stateVersion(...args); }
  detail(...args: Parameters<StateService['detail']>): ReturnType<StateService['detail']> { return this.stateService.detail(...args); }
}

import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentDTO, GateDTO, MergeSnapshot, MergeSnapshotData, MessageDTO, Provider, ToolRequest, ToolResponse,
} from '../shared/protocol.js';
import { SUPPORTED_PROVIDERS } from '../shared/protocol.js';
import type { CloudCli } from './cloudcli.js';
import type { GitOps, WorkingTreeSnapshot } from './git.js';
import type { Prompts } from './prompts.js';
import type { Store } from './store.js';
import {
  DEFAULT_QUOTA_BACKOFF_MINUTES, detectQuota, formatUtc, MAX_PAUSE_MS, MAX_QUOTA_BACKOFF_MINUTES, type QuotaHit,
} from './quota.js';
import { extractUsage, type TurnUsage } from './usage.js';
import { createRuntimeState, type RuntimeState } from './runtime.js';
import {
  clipLine, describeEvent, fail, firstLine, formatInbox, formatResultSummary, groupBy, handoverTask, hex, isTestPath,
  parseFindings, positiveInt, pushActivity, resumeText, reviewSummary, reviewTask, reworkMessage, snapshotSummary, str,
  ToolError, withRepoMutex,
} from './helpers.js';
import { StateService } from './state.js';
import { DeliveryService } from './delivery.js';
import { ReviewService } from './review.js';
import { MergeService } from './merge.js';
import { LifecycleService } from './lifecycle.js';
import { TurnService } from './turns.js';
import { ToolRouter } from './tool-router.js';

export { ToolError, isTestPath, pushActivity } from './helpers.js';

export const MAX_WORKERS = 4;
/** Roles that only read. Every other role (including custom ones) writes and gets its own worktree. */
export const READONLY_ROLES = new Set(['planner', 'reviewer']);
export const DEFAULT_ROLE_PROVIDERS: Record<string, Provider> = {
  planner: 'claude', coder: 'claude', reviewer: 'codex', tester: 'claude',
};
const BACKOFF_MIN = 3_000;
/** A shim blocked on wait_for_agents/gate_wait polls every few seconds; it holds the lead's inbox while the lease is fresh. */
const LEASE_MS = 15_000;
/**
 * Lease on a message while a turn carries it. Renewed on every tick while the turn runs in this process, so an
 * expired lease means the process that dispatched it is gone.
 */
export const DISPATCH_LEASE_MS = 120_000;
const FINISHED_STATUSES = new Set(['idle', 'reported', 'merged', 'error', 'ended', 'interrupted']);
/**
 * Statuses that never receive pushed turns: an interrupted worker waits for the lead to decide; a paused one waits for
 * its resume time (messages to it stay queued until then).
 */
const NO_DELIVERY = new Set(['merged', 'ended', 'interrupted', 'paused']);
/** Statuses the tab's Resume action applies to (a paused worker resumes early). */
const RESUMABLE = new Set(['paused', 'error', 'interrupted']);
const ORPHAN_NOTE = 'Their turn may have partially executed (files half-edited, commands run), so their task was NOT '
  + 're-sent automatically.';

/** How often a worker whose turn outlived a broker restart is re-checked with CloudCLI. */
export const DETACHED_CHECK_MS = 30_000;
const GONE = new Set(['ended', 'merged']);
/** A run marked ending for this long with no endRun in progress here gets its stop finished by tick(). */
export const ENDING_RETRY_MS = 30_000;

const BACKOFF_MAX = 60_000;

/** A worktree endRun kept: the agent may still be writing in it, or the path no longer provably belongs to the run. */
export interface FailedWorktree { agentId: string; path: string; reason: string }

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
  private get backoff() { return this.runtime.backoff; }
  private get leases() { return this.runtime.leases; }
  private get waiting() { return this.runtime.waiting; }
  private get inflight() { return this.runtime.inflight; }
  private get dispatches() { return this.runtime.dispatches; }
  private get detached() { return this.runtime.detached; }
  private get openTurns() { return this.runtime.openTurns; }
  private get endRunsInProgress() { return this.runtime.endRunsInProgress; }
  private get finishing() { return this.runtime.finishing; }
  private get handingOff() { return this.runtime.handingOff; }
  private get reviewing() { return this.runtime.reviewing; }
  private get checkingDetached() { return this.runtime.checkingDetached; }
  private set checkingDetached(value: boolean) { this.runtime.checkingDetached = value; }
  private now: () => number;
  private log: (...args: unknown[]) => void;

  constructor(private d: BrokerDeps) {
    this.now = d.now ?? Date.now;
    this.log = d.log ?? (() => undefined);
    this.stateService = new StateService(d);
    this.deliveryService = new DeliveryService({ deps: d, runtime: this.runtime, now: this.now, log: this.log,
      call: (name, args) => (this as any)[name](...args) });
    this.reviewService = new ReviewService({ deps: d, runtime: this.runtime, now: this.now, log: this.log,
      call: (name, args) => (this as any)[name](...args) });
    this.mergeService = new MergeService({ deps: d, runtime: this.runtime, now: this.now, log: this.log,
      call: (name, args) => (this as any)[name](...args) });
    this.lifecycleService = new LifecycleService({ deps: d, runtime: this.runtime, now: this.now, log: this.log,
      call: (name, args) => (this as any)[name](...args) });
    this.turnService = new TurnService({ deps: d, runtime: this.runtime, now: this.now, log: this.log,
      call: (name, args) => (this as any)[name](...args) });
    this.toolRouter = new ToolRouter({ deps: d, runtime: this.runtime, now: this.now, log: this.log,
      call: (name, args) => (this as any)[name](...args) });
  }

  private holdLease(...args: any[]) { return (this.deliveryService.holdLease as any)(...args); }
  private leased(...args: any[]) { return (this.deliveryService.leased as any)(...args); }
  private queueMessage(...args: any[]) { return (this.deliveryService.queueMessage as any)(...args); }
  kick(...args: any[]) { return (this.deliveryService.kick as any)(...args); }
  tick(...args: any[]) { return (this.deliveryService.tick as any)(...args); }
  private deliver(...args: any[]) { return (this.deliveryService.deliver as any)(...args); }
  private sweepOrphans(): ReturnType<DeliveryService['sweepOrphans']> { return this.deliveryService.sweepOrphans(); }
  private waitForAgents(...args: any[]) { return (this.deliveryService.waitForAgents as any)(...args); }
  async settle(...args: any[]) { return (this.deliveryService.settle as any)(...args); }
  private track(...args: any[]) { return (this.deliveryService.track as any)(...args); }
  reviewExemptRoles(...args: any[]) { return (this.reviewService.reviewExemptRoles as any)(...args); }
  setReviewExemptRoles(...args: any[]) { return (this.reviewService.setReviewExemptRoles as any)(...args); }
  private reviewExemptForFiles(...args: any[]) { return (this.reviewService.reviewExemptForFiles as any)(...args); }
  private reviewExemptForAgent(...args: any[]) { return (this.reviewService.reviewExemptForAgent as any)(...args); }
  private providerUnavailableUntil(...args: any[]) { return (this.reviewService.providerUnavailableUntil as any)(...args); }
  private markReviewProviderUnavailable(...args: any[]) { return (this.reviewService.markReviewProviderUnavailable as any)(...args); }
  private requestReview(...args: any[]) { return (this.reviewService.requestReview as any)(...args); }
  private failActiveReviewer(...args: any[]) { return (this.reviewService.failActiveReviewer as any)(...args); }
  private consumePendingAutoReview(...args: any[]) { return (this.reviewService.consumePendingAutoReview as any)(...args); }
  private autoEndReportedReadOnly(...args: any[]) { return (this.reviewService.autoEndReportedReadOnly as any)(...args); }
  decideGate(...args: any[]) { return (this.mergeService.decideGate as any)(...args); }
  gateDiff(...args: any[]) { return (this.mergeService.gateDiff as any)(...args); }
  private withLeadRepo<T>(lead: AgentDTO, fn: () => Promise<T>): Promise<T> { return this.mergeService.withLeadRepo(lead, fn); }
  deleteMergedBranches(...args: any[]) { return (this.mergeService.deleteMergedBranches as any)(...args); }
  userMessage(...args: any[]) { return (this.lifecycleService.userMessage as any)(...args); }
  private workerInFlight(...args: any[]) { return (this.lifecycleService.workerInFlight as any)(...args); }
  private holdsSlot(...args: any[]) { return (this.lifecycleService.holdsSlot as any)(...args); }
  private slotHolders(runId: string, except?: string): AgentDTO[] { return this.lifecycleService.slotHolders(runId, except); }
  private slotWait(...args: any[]) { return (this.lifecycleService.slotWait as any)(...args); }
  private resume(...args: any[]) { return (this.lifecycleService.resume as any)(...args); }
  private pausedWait(...args: any[]) { return (this.lifecycleService.pausedWait as any)(...args); }
  private pause(...args: any[]) { return (this.lifecycleService.pause as any)(...args); }
  resumeWorker(...args: any[]) { return (this.lifecycleService.resumeWorker as any)(...args); }
  cancelAutoResume(...args: any[]) { return (this.lifecycleService.cancelAutoResume as any)(...args); }
  private resumeDue(...args: any[]) { return (this.lifecycleService.resumeDue as any)(...args); }
  endAgent(...args: any[]) { return (this.lifecycleService.endAgent as any)(...args); }
  private handoffAgent(...args: any[]) { return (this.lifecycleService.handoffAgent as any)(...args); }
  private removeAgentWorktree(...args: any[]) { return (this.lifecycleService.removeAgentWorktree as any)(...args); }
  private processing(...args: any[]) { return (this.lifecycleService.processing as any)(...args); }
  private uniqueId(prefix: string, taken: (id: string) => boolean): string { return this.lifecycleService.uniqueId(prefix, taken); }
  endRun(...args: any[]) { return (this.lifecycleService.endRun as any)(...args); }
  private finishStop(...args: any[]) { return (this.lifecycleService.finishStop as any)(...args); }
  private retryStalledStops(...args: any[]) { return (this.lifecycleService.retryStalledStops as any)(...args); }
  private runOpen(...args: any[]) { return (this.lifecycleService.runOpen as any)(...args); }
  private stopRun(...args: any[]) { return (this.lifecycleService.stopRun as any)(...args); }
  private removeRunWorktrees(...args: any[]) { return (this.lifecycleService.removeRunWorktrees as any)(...args); }
  private stillWorking(...args: any[]) { return (this.lifecycleService.stillWorking as any)(...args); }
  private endedRunAnswer(...args: any[]) { return (this.lifecycleService.endedRunAnswer as any)(...args); }
  recordWorkspaceEvent(...args: any[]) { return (this.lifecycleService.recordWorkspaceEvent as any)(...args); }
  recover(): Promise<{ interrupted: string[]; detached: string[]; requeued: number[] }> { return this.turnService.recover(); }
  private checkDetached(...args: any[]) { return (this.turnService.checkDetached as any)(...args); }
  private parentSessionFor(...args: any[]) { return (this.turnService.parentSessionFor as any)(...args); }
  private runTurn(...args: any[]) { return (this.turnService.runTurn as any)(...args); }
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

  // ── MCP tools ─────────────────────────────────────────────────────



  /**
   * Identity comes from what the shim observed (provider session id), never from the model.
   * `agent_id` is only used to bind a freshly spawned worker on its first call (before its provider id is known),
   * or as a last resort when the provider exposes no session id at all.
   */


  // ── user actions from the tab ─────────────────────────────────────



  // ── worker slots ──────────────────────────────────────────────────
  /** Includes turns owned by this process and turns found running after recovery. */

  /**
   * Whether a worker takes one of the MAX_WORKERS slots: it is working (or its turn outlived a restart), it is
   * interrupted or paused (it will continue), it has work queued or in flight, or it is a writer whose unmerged worktree could still be merged.
   * Finished read-only workers without pending messages, and ended/merged workers, hold none.
   */
  /** Rework for a worker that holds no slot needs a free one; null when it can be delivered as usual. */

  /** A message to an interrupted worker is the decision to continue it in its session. */

  /** A message to a paused worker waits for its resume. null when it is not paused. */

  /**
   * A worker's turn failed on a provider usage/rate limit: pause it until the quota resets (or the configured backoff)
   * instead of marking it failed. `nudge`: CloudCLI had accepted the turn, so the resume must tell it that the turn was
   * cut off. Messages carried by a turn that was never accepted are back in the queue and are simply delivered then.
   */

  /**
   * Continues a paused, failed or interrupted worker in its own session (tick() for a due pause, or the user's Resume
   * button). It goes idle and, when it was cut off mid-turn, gets one resume message. That message is an ordinary
   * delivery: never repeated, and if this turn hits the limit again the worker is paused again with a fresh time.
   */

  /** The user cancelled a paused worker's auto-resume: it becomes interrupted and the lead decides. */

  /** tick(): resumes every paused worker whose time has come (never in a run that is ending or ended). */

  /** Opens one immutable review round and starts its purpose-built read-only reviewer. */


  /**
   * Ends one worker (lead tool `end_agent`, or the user from the tab): it stops receiving messages and frees its
   * slot. Its worktree is only deleted when asked; its branch is always kept. `by` null = the user.
   */

  /** Frees a read-only worker only after report_result was accepted and its turn is no longer running. */

  /** Validated rework is queued atomically with reopening, so auto-end can never cancel or strand it. */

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

  /** endAgent's worktree removal (caller holds the lead repository lock). Returns the sentence for the reply. */

  /** Whether the agent's CloudCLI session is running a turn. false also when it never had a session or a turn. */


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

  /** Completes a stop that endRun persisted but did not finish (restart, or an endRun that died). ending_at stays. */

  /** tick(): a run marked ending for ENDING_RETRY_MS with no endRun in progress here gets its stop finished. */

  /** Whether turns, spawns, gate decisions and merges may still happen in this run. */

  /** The stop barrier of endRun. Synchronous on purpose. False when the run had already ended. */


  /** Why an agent's worktree must not be deleted yet, or null when it is provably idle. */

  /** Runs `fn` under the process-wide lock of the lead's repository (no lock if that repository is gone). */

  /**
   * A lead still blocked in gate_wait / gate_decide / wait_for_agents when the user ended its run gets the
   * outcome instead of "not part of a run". null = not such a call.
   */

  /** User-requested cleanup, deliberately separate from endRun: branches are never removed automatically. */


  // ── state for the tab ─────────────────────────────────────────────
  state(...args: Parameters<StateService['state']>) { return this.stateService.state(...args); }
  stateVersion(...args: Parameters<StateService['stateVersion']>) { return this.stateService.stateVersion(...args); }
  detail(...args: Parameters<StateService['detail']>) { return this.stateService.detail(...args); }

  // ── delivery ──────────────────────────────────────────────────────
  /** Schedules a delivery pass. Safe to call often. */

  /** One delivery pass: push queued messages to every idle recipient. Also driven by a timer in server.ts. */

  /** Pushes an agent's queued messages as one turn if it can take one now (queued → dispatching). */

  /** A worker's first turn carries its task inside the rendered worker prompt; later turns are inbox batches. */

  /**
   * Messages left in `dispatching` by a process that is gone (lease expired, not carried by this process).
   * A worker's are closed, never re-sent: the turn that carried them may have acted on them, so retrying is the
   * lead's call. A lead's go back to the queue (known limitation: a lead turn cut off mid-way may repeat).
   */

  /**
   * Startup recovery (awaited by server.ts before serving). Nothing is in flight in this fresh process, so for each
   * worker still marked starting/running CloudCLI is asked whether its session is still processing:
   *  - false → `interrupted`: the lead decides (continue via send_message, or end_agent);
   *  - true  → stays `running`, detached from us: re-checked every DETACHED_CHECK_MS; its report_result still counts;
   *  - null (unknown) → `interrupted`, and end_agent refuses to delete its worktree until CloudCLI says idle.
   * Its in-flight messages are closed either way (never re-sent automatically). Orphaned lead dispatches whose
   * lease expired go back to the queue; younger ones are swept by later ticks.
   */

  /** Follows workers whose turn outlived a restart until CloudCLI reports their session idle. */

  /** Workers whose result is still expected soon (a paused one may take hours, so it does not hold back results). */

  /**
   * One poll of wait_for_agents. The shim repeats it until `pending` is false, so the lead's tool call stays open
   * like a native subagent call. Returns at once on anything that needs the lead: a failure, a worker's question,
   * a user message or gate decision.
   */

  /** Waits for every pending dispatch and delivery (used by tests and shutdown). */


  /**
   * The session a worker's NEW session nests under in CloudCLI's sidebar: the lead's (app id, else provider id). null
   * for the lead itself, and unless the host says it supports child sessions (unknown = no).
   */

  /**
   * Sends one turn carrying the claimed (dispatching) messages `msgIds` to an agent's session through CloudCLI.
   * They become delivered when the turn was accepted and finished, and go back to the queue otherwise.
   */
}

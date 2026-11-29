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
  async handleTool(req: ToolRequest): Promise<ToolResponse> {
    try {
      const out = await this.dispatchTool(req);
      return typeof out === 'string' ? { ok: true, text: out } : { ok: true, ...out };
    } catch (e) {
      if (!(e instanceof ToolError)) this.log('tool error', { tool: req.tool, error: e });
      return { ok: false, text: e instanceof ToolError ? e.message : `internal error: ${(e as Error).message}` };
    }
  }


  private async dispatchTool(req: ToolRequest): Promise<string | Omit<ToolResponse, 'ok'>> {
    const { store } = this.d;
    let me = this.identify(req);
    let preface = '';
    if (!me && (req.tool === 'submit_plan' || req.tool === 'spawn_agent')) {
      me = this.promote(req);
      const run = store.run(me.runId)!;
      preface = this.d.prompts.lead({ run_id: run.id, agent_id: me.id, max_workers: String(MAX_WORKERS) }) + '\n\n---\n\n';
    }
    if (!me) {
      const ended = this.endedRunAnswer(req);
      if (ended !== null) return ended;
      fail('You are not part of a coagent run. A run starts when a session calls submit_plan (it becomes the lead).');
    }
    const agent = me!;
    const run = store.run(agent.runId)!;
    const lead = store.agent(run.leadAgentId)!;
    const isLead = agent.id === lead.id;
    const requireLead = () => { if (!isLead) fail(`Only the lead (${lead.id}) can call ${req.tool}.`); };
    const a = req.args;
    if (GONE.has(agent.status) && req.tool !== 'list_agents') {
      fail(`You (${agent.id}) are ${agent.status} and no longer take part in run ${run.id}. Stop working and END YOUR TURN.`);
    }

    switch (req.tool) {
      case 'submit_plan': {
        requireLead();
        const plan = str(a.plan, 'plan');
        if (a.auto_review === true) store.setJson(`autoReview:${run.id}`, {
          enabled: true, maxRounds: positiveInt(a.max_rounds, 3, 'max_rounds'),
        });
        const prev = store.pendingGate(run.id, 'plan', null);
        if (prev && store.decideGate(prev.id, 'rejected', 'superseded by a newer plan')) {
          store.addEvent(run.id, agent.id, 'gate_decided', { gate: prev.id, kind: 'plan', status: 'rejected', comment: 'superseded by a newer plan' });
        }
        const id = store.addGate(run.id, 'plan', agent.id, null, plan);
        store.setPlanStatus(run.id, 'pending');
        store.addEvent(run.id, agent.id, 'gate_opened', { gate: id, kind: 'plan' });
        return {
          text: `${preface}Plan submitted as gate #${id}. The user reviews it in the CoAgent tab. `
            + 'END YOUR TURN NOW; the decision will arrive as a new message.',
          gate: { id, kind: 'plan', title: `Approve the plan from ${agent.id}?`, body: plan },
        };
      }

      case 'spawn_agent': {
        requireLead();
        if (run.planStatus !== 'approved') {
          fail(`${preface}The plan must be approved before spawning (plan status: ${run.planStatus}). Call submit_plan first.`);
        }
        const role = str(a.role, 'role').toLowerCase().replace(/[^a-z0-9_-]/g, '');
        const task = str(a.task, 'task');
        const provider = (typeof a.provider === 'string' && a.provider ? a.provider : this.roleProviders()[role] ?? 'claude') as Provider;
        if (!SUPPORTED_PROVIDERS.includes(provider)) fail(`Unsupported provider "${provider}". Use one of: ${SUPPORTED_PROVIDERS.join(', ')}.`);
        const full = () => {
          const used = this.slotHolders(run.id);
          if (used.length >= MAX_WORKERS) {
            fail(`Worker limit reached (${MAX_WORKERS} in use: ${used.map((x) => `${x.id} ${x.status}`).join(', ')}). `
              + 'Merge the ones that are done, or end_agent the ones you no longer need.');
          }
        };
        full();
        const id = this.uniqueId(role, (x) => !!store.agent(x));
        let cwd = lead.cwd;
        let branch: string | null = null;
        let worktreePath: string | null = null;
        if (!READONLY_ROLES.has(role)) {
          try {
            ({ worktreePath, branch } = await this.d.git.createWorktree(lead.cwd, run.id, id));
          } catch (e) {
            fail(`Could not create a worktree for the ${role}: ${(e as Error).message.split('\n')[0]}`);
          }
          cwd = worktreePath!;
        }
        try {
          // Agent, spawn event and task message land together, before any dispatch: a crash after this point
          // leaves a queued task that is delivered (or recovered) like any other message.
          store.transaction(() => {
            // ended (or is ending) while the worktree was created
            if (!this.runOpen(run.id)) fail('This run has ended.');
            full(); // re-checked: another spawn may have finished while the worktree was created
            store.createAgent({ id, runId: run.id, role, provider, cwd, branch, worktreePath, status: 'starting', task });
            const inherited = store.getJson<{ enabled: boolean; maxRounds: number }>(`autoReview:${run.id}`, { enabled: false, maxRounds: 3 });
            if (a.auto_review === true || inherited.enabled) store.setJson(`autoReview:${id}`, {
              enabled: true, maxRounds: positiveInt(a.max_rounds, inherited.maxRounds || 3, 'max_rounds'),
            });
            store.addEvent(run.id, id, 'spawned', { by: lead.id, role, provider, branch });
            store.addMessage(run.id, lead.id, id, 'message', task);
          });
        } catch (e) {
          if (worktreePath) await this.d.git.discardWorktree(lead.cwd, worktreePath, branch!);
          throw e;
        }
        this.deliver(id);
        return `Spawned ${id} (role ${role}, provider ${provider}) in ${cwd}${branch ? ` on branch ${branch}` : ''}. `
          + 'Spawn any other workers you need, then call wait_for_agents (mode "all" for independent parallel tasks, '
          + '"any" when later steps depend on earlier results).';
      }

      case 'send_message': {
        const toRaw = str(a.to, 'to');
        const body = str(a.body, 'body');
        const to = toRaw === 'lead' ? lead.id : toRaw;
        const target = store.agent(to);
        if (!target || target.runId !== run.id) fail(`No agent "${toRaw}" in this run. Use list_agents.`);
        if (to === agent.id) fail('You cannot message yourself.');
        const { wait } = this.queueMessage(target!, agent.id, body);
        this.kick();
        return `Message queued for ${to}. ${wait ?? `It is delivered when ${to} is idle (or when it calls read_inbox).`}`;
      }

      case 'read_inbox': {
        const msgs = store.undelivered(agent.id);
        store.markDelivered(msgs.map((m) => m.id));
        return msgs.length ? formatInbox(agent.id, msgs) : 'No new messages.';
      }

      case 'report_result': {
        if (isLead) fail('The lead reports to the user directly, not via report_result.');
        if (agent.role.toLowerCase() === 'reviewer' && store.reviewForReviewer(agent.id)) {
          fail('This reviewer has an active structured review; use report_review, not report_result.');
        }
        const rawSummary = str(a.summary, 'summary');
        const structured = a.details !== undefined || a.files !== undefined || a.verification !== undefined || a.open_issues !== undefined;
        let summary = rawSummary;
        let details = typeof a.details === 'string' && a.details.trim() ? a.details : null;
        if (rawSummary.length > 1000) {
          if (structured) fail('summary must be at most 1000 characters; put the full text in details.');
          details = rawSummary;
          const note = '… (truncated, full text via get_result)';
          summary = `${rawSummary.slice(0, 1000 - note.length)}${note}`;
        }
        const files = a.files === undefined ? [] : Array.isArray(a.files) && a.files.every((x) => typeof x === 'string')
          ? a.files.map(String) : fail('files must be an array of strings.');
        const verification = typeof a.verification === 'string' && a.verification.trim() ? a.verification.trim() : null;
        const openIssues = typeof a.open_issues === 'string' && a.open_issues.trim() ? a.open_issues.trim() : null;
        const body = formatResultSummary(agent.id, { summary, files, verification, openIssues });
        store.transaction(() => {
          store.setAgentResult(agent.id, { summary, details, files, verification, openIssues });
          store.addMessage(run.id, agent.id, lead.id, 'result', body);
          // The turn that carried its task has done its job: acknowledge it now, so a crash before the stream
          // closes can never re-send the task.
          store.completeDispatch(store.dispatching(agent.id).map((m) => m.id));
        });
        if (!store.busy.has(agent.id)) this.autoEndReportedReadOnly(agent.id);
        this.kick();
        const auto = store.getJson<{ enabled: boolean; maxRounds: number }>(`autoReview:${agent.id}`, { enabled: false, maxRounds: 3 });
        const prior = store.reviews(run.id, agent.id).length;
        const autoExempt = auto.enabled && agent.branch ? await this.reviewExemptForAgent(lead, store.agent(agent.id)!) : false;
        if (auto.enabled && agent.branch && !autoExempt && prior < auto.maxRounds) {
          // report_review/report_result runs inside the provider turn, so the writer is still busy here. runTurn opens
          // the review after that turn has completely closed; the persisted flag survives any small timing gap.
          if (store.busy.has(agent.id)) {
            store.setJson(`autoReviewPending:${agent.id}`, true);
            return `Result sent to ${lead.id}. Automatic review will start when this turn closes. END YOUR TURN NOW.`;
          }
          try {
            const started = await this.requestReview(run.id, lead, agent.id, null, null, true);
            return `Result sent to ${lead.id}. ${started} END YOUR TURN NOW.`;
          } catch (error) {
            store.addMessage(run.id, null, lead.id, 'system',
              `Automatic review for ${agent.id} could not start: ${firstLine(error)} The reported result was kept; request_review manually.`);
            this.kick();
          }
        }
        if (auto.enabled && agent.branch && prior >= auto.maxRounds) {
          store.addMessage(run.id, null, lead.id, 'system', `${agent.id} reported after ${prior} review rounds; automatic review is capped at ${auto.maxRounds}. Decide whether to request_review again or skip review with a reason.`);
        }
        return `Result sent to ${lead.id}. END YOUR TURN NOW. You may receive rework in this session later.`;
      }

      case 'get_result': {
        requireLead();
        const wid = str(a.worker, 'worker');
        const worker = store.agent(wid);
        if (!worker || worker.runId !== run.id || worker.role === 'lead') fail(`No worker "${wid}" in this run.`);
        const result = store.resultDetails(wid);
        if (!result?.summary) fail(`${wid} has not reported a result.`);
        const reported = result!;
        const part = typeof a.part === 'string' ? a.part : 'details';
        const values: Record<string, unknown> = { summary: reported.summary, details: reported.details ?? reported.summary,
          files: reported.files, verification: reported.verification, open_issues: reported.openIssues };
        if (!Object.hasOwn(values, part)) fail('part must be details, summary, files, verification, or open_issues.');
        const value = values[part];
        return `${wid} result ${part}:\n${Array.isArray(value) ? value.join('\n') : value ?? '(none)'}`;
      }

      case 'request_review': {
        requireLead();
        const wid = str(a.worker, 'worker');
        const focus = typeof a.focus === 'string' && a.focus.trim() ? a.focus.trim() : null;
        const provider = typeof a.provider === 'string' && a.provider ? a.provider as Provider : null;
        return this.requestReview(run.id, lead, wid, focus, provider, false);
      }

      case 'report_review': {
        if (isLead) fail('The lead cannot report a worker review.');
        if (agent.role !== 'reviewer') fail('Only a reviewer created by request_review can call report_review.');
        const review = store.reviewForReviewer(agent.id) ?? fail(`${agent.id} has no active review.`);
        const verdict = a.verdict === 'pass' || a.verdict === 'block' ? a.verdict : fail('"verdict" must be pass or block.');
        const findings = parseFindings(a.findings);
        if (verdict === 'block' && findings.length === 0) fail('A blocking review must include at least one finding.');
        store.transaction(() => {
          store.decideReview(review.id, verdict === 'pass' ? 'passed' : 'blocked', verdict, findings);
          store.updateAgent(agent.id, { result: reviewSummary(review.round, verdict, findings), status: 'ended' });
          store.completeDispatch(store.dispatching(agent.id).map((m) => m.id));
          store.cancelQueued(agent.id);
          store.addEvent(run.id, agent.id, 'agent_ended', { by: 'review protocol', review: review.id });
          store.addMessage(run.id, agent.id, lead.id, 'result', reviewSummary(review.round, verdict, findings));
          if (verdict === 'block') store.addMessage(run.id, agent.id, review.subjectWorker, 'message', reworkMessage(review.round, findings));
        });
        this.kick();
        return `Review round ${review.round} ${verdict === 'pass' ? 'passed' : 'blocked'}. ${agent.id} was ended automatically. END YOUR TURN NOW.`;
      }

      case 'request_merge': {
        requireLead();
        const wid = str(a.worker, 'worker');
        const w = store.agent(wid);
        if (!w || w.runId !== run.id) fail(`No worker "${wid}" in this run.`);
        if (!w!.branch || !w!.worktreePath) fail(`${wid} is a read-only role and has nothing to merge.`);
        if (w!.status === 'merged') fail(`${wid} is already merged.`);
        if (w!.status === 'ended') fail(`${wid} was ended.`);
        if (w!.status === 'interrupted') fail(`${wid} is interrupted; resume or rework it before requesting a merge.`);
        if (w!.status === 'paused') fail(`${wid} is paused by a provider limit mid-task; let it resume (or handoff_agent it) before requesting a merge.`);
        if (this.workerInFlight(wid)) fail(`${wid} is still running; wait for it to finish before requesting a merge.`);
        const skip = a.skip_review === true;
        const skipReason = skip ? str(a.reason, 'reason') : null;
        const note = typeof a.note === 'string' && a.note.trim() ? a.note.trim() : (w!.result ?? '(no summary)');
        const worktreePath = w!.worktreePath!;
        // Serialized with merges and endRun on this repository: the worktree cannot be removed under us.
        const opened = await this.withLeadRepo(lead, async () => {
          const recheck = () => {
            if (!this.runOpen(run.id)) fail('This run has ended.');
            const cur = store.agent(wid)!;
            if (GONE.has(cur.status) || cur.worktreePath !== worktreePath) fail(`${wid} is ${cur.status}; there is nothing to merge.`);
          };
          recheck(); // e.g. end_agent got the lock first
          const existing = store.pendingGate(run.id, 'merge', wid);
          if (existing) return existing.id;
          await this.d.git.commitAll(worktreePath, `coagent: uncommitted work from ${w!.id}`);
          const snapshot = await this.d.git.mergeSnapshot(lead.cwd, worktreePath, w!.branch!);
          recheck();
          const exempt = this.reviewExemptForFiles(w!.role, snapshot.files);
          const latest = store.latestReview(run.id, wid);
          if (!exempt && !skip) {
            if (!latest) fail(`${wid} has no review. Call request_review first, or pass skip_review: true with a reason.`);
            const reviewed = latest!;
            if (reviewed.status !== 'passed') fail(`${wid}'s latest review (round ${reviewed.round}) is ${reviewed.status}. Address it and request_review again, or skip with a reason.`);
            if (reviewed.workerHead !== snapshot.workerHead) {
              fail(`${wid} has changes after the review; request_review again.`);
            }
          }
          return store.transaction(() => {
            let rounds = store.reviews(run.id, wid);
            const gateId = store.addGate(run.id, 'merge', agent.id, wid, note, snapshot, rounds, skipReason);
            if (skip && (!latest || latest.status !== 'skipped' || latest.workerHead !== snapshot.workerHead)) {
              store.skipReview(run.id, wid, (latest?.round ?? 0) + 1, w!.provider, snapshot.workerHead);
              rounds = store.reviews(run.id, wid);
              store.updateGateReviews(gateId, rounds);
            }
            store.addEvent(run.id, agent.id, 'gate_opened', { gate: gateId, kind: 'merge', subject: wid });
            return { gateId, snapshot, rounds };
          });
        });
        if (typeof opened === 'number') return `Merge request for ${wid} is already pending as gate #${opened}. END YOUR TURN.`;
        const { gateId: id, snapshot, rounds } = opened;
        return {
          text: `Merge request for ${wid} (${w!.branch} → your checked-out branch) submitted as gate #${id}. `
            + 'END YOUR TURN; the outcome arrives as a new message.',
          gate: { id, kind: 'merge', title: `Merge ${wid} (${w!.branch}) into ${lead.id}'s branch?`, body: skipReason ? `${note}\n\nReview skipped: ${skipReason}` : note,
            snapshot: { ...snapshotSummary(snapshot), reviews: rounds, skipReviewReason: skipReason } },
        };
      }

      case 'wait_for_agents':
        requireLead();
        return this.waitForAgents(run.id, lead.id, a);

      case 'end_agent': {
        requireLead();
        const wid = str(a.worker, 'worker');
        const w = store.agent(wid);
        if (!w || w.runId !== run.id) fail(`No worker "${wid}" in this run.`);
        return this.endAgent(wid, a.remove_worktree === true, lead.id);
      }

      case 'handoff_agent': {
        requireLead();
        const wid = str(a.worker, 'worker');
        const provider = str(a.provider, 'provider') as Provider;
        const note = typeof a.note === 'string' && a.note.trim() ? a.note.trim() : null;
        return this.handoffAgent(run.id, lead, wid, provider, note);
      }

      case 'gate_wait':
      case 'gate_decide': {
        requireLead();
        const gate = store.gate(Number(a.gate));
        if (!gate || gate.runId !== run.id) fail(`No gate #${String(a.gate)} in this run.`);
        if (req.tool === 'gate_decide' && gate!.status === 'pending') {
          await this.decideGate(gate!.id, a.approve === true, typeof a.comment === 'string' && a.comment.trim() ? a.comment.trim() : null);
        }
        this.holdLease(lead.id);
        // gate_decide always answers with the decision, even if a concurrent gate_wait poll already picked it up.
        const msg = store.undeliveredGateMessage(gate!.id) ?? (req.tool === 'gate_decide' ? store.lastGateMessage(gate!.id) : null);
        if (!msg) {
          return store.gate(gate!.id)!.status === 'pending'
            ? { text: 'Waiting for the user to decide.', pending: true }
            : `Gate #${gate!.id} is already ${store.gate(gate!.id)!.status}; its decision was delivered earlier.`;
        }
        store.markDelivered([msg.id]);
        return msg.body;
      }

      case 'list_agents': {
        const all = store.agents(run.id);
        const includeFinished = a.include_finished === true;
        const visible = includeFinished ? all : all.filter((x) => x.role === 'lead'
          || !['merged', 'ended'].includes(x.status)
          || (x.status === 'ended' && !READONLY_ROLES.has(x.role) && !!x.worktreePath));
        const hidden = all.filter((x) => !visible.includes(x));
        const rows = visible.map((x) =>
          `- ${x.id}${x.id === agent.id ? ' (you)' : ''}: role=${x.role} provider=${x.provider} status=${x.status}`
          + `${x.status === 'paused' && x.resumeAt ? ` (auto-resume at ${formatUtc(Date.parse(x.resumeAt))})` : ''}`
          + `${store.busy.has(x.id) ? ' [running]' : ''} cwd=${x.cwd}${x.branch ? ` branch=${x.branch}` : ''}`);
        const merged = hidden.filter((x) => x.status === 'merged').length;
        const ended = hidden.filter((x) => x.status === 'ended').length;
        const note = includeFinished ? '' : `\n${hidden.length} finished agents hidden (merged: ${merged}, ended: ${ended}); pass include_finished: true to list them`;
        return `Run ${run.id} (plan: ${run.planStatus})\n${rows.join('\n')}${note}`;
      }
    }
    return fail(`Unknown tool ${req.tool}`);
  }

  /**
   * Identity comes from what the shim observed (provider session id), never from the model.
   * `agent_id` is only used to bind a freshly spawned worker on its first call (before its provider id is known),
   * or as a last resort when the provider exposes no session id at all.
   */
  private identify(req: ToolRequest): AgentDTO | null {
    const { store, cloudcli } = this.d;
    const { provider, providerSessionId } = req.caller;
    const claimed = typeof req.args.agent_id === 'string' ? req.args.agent_id.trim() : '';
    const claimedAgent = claimed ? store.agent(claimed) : null;
    const claimedActive = claimedAgent && store.run(claimedAgent.runId)?.status === 'active' ? claimedAgent : null;

    if (provider && providerSessionId) {
      const known = store.agentByProviderSession(provider, providerSessionId);
      if (known) return known;
      if (!claimedActive) return null;
      if (claimedActive.provider !== provider) fail(`agent_id ${claimed} belongs to a ${claimedActive.provider} session.`);
      if (!claimedActive.providerSessionId) {
        store.updateAgent(claimedActive.id, { providerSessionId });
        return store.agent(claimedActive.id);
      }
      // Provider ids can be replaced on resume; accept the new one only if CloudCLI maps it to the same app session.
      const info = cloudcli.sessionByProviderId(providerSessionId);
      if (info && claimedActive.appSessionId && info.appSessionId === claimedActive.appSessionId) {
        store.updateAgent(claimedActive.id, { providerSessionId });
        return store.agent(claimedActive.id);
      }
      return fail(`agent_id ${claimed} does not match the calling session.`);
    }
    return claimedActive;
  }

  private promote(req: ToolRequest): AgentDTO {
    const { store, cloudcli } = this.d;
    const { provider, providerSessionId } = req.caller;
    if (!provider || !providerSessionId) {
      fail('Cannot identify the calling session, so it cannot become a lead. Lead from a CloudCLI Claude or Codex session.');
    }
    const info = cloudcli.sessionByProviderId(providerSessionId!);
    if (!info) fail('This session is not managed by CloudCLI, so coagent cannot deliver messages to it. Open it in CloudCLI first.');
    const projectPath = info!.projectPath || req.caller.cwd || fail('Cannot determine the project path of this session.');
    const runId = this.uniqueId('r', (x) => !!store.run(x));
    const leadId = this.uniqueId('lead', (x) => !!store.agent(x));
    store.transaction(() => {
      store.createRun(runId, leadId, projectPath);
      store.createAgent({
        id: leadId, runId, role: 'lead', provider: provider!, providerSessionId, appSessionId: info!.appSessionId,
        cwd: projectPath, status: 'lead',
      });
    });
    store.addEvent(runId, leadId, 'run_started', { provider });
    this.log('run started', { runId, agentId: leadId });
    return store.agent(leadId)!;
  }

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


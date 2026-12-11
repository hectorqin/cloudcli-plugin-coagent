/** Merge gates, immutable snapshots, repository locking, merge decisions, and branch cleanup. */
import type { AgentDTO, GateDTO, MergeStrategyName, Provider, PullRequestDTO, ReviewFinding } from '../shared/protocol.js';
import { fail, reworkMessage, str, withRepoMutex } from './helpers.js';
import type { BaseFeatureContext } from './feature.js';
import { GONE } from './constants.js';

export interface MergeContext extends BaseFeatureContext {
  kick(): void;
  runOpen(runId: string): boolean;
  workerInFlight(agentId: string): boolean;
  spawnDelegation(requestId: string): Promise<void>;
  requestReview(runId: string, lead: AgentDTO, workerId: string, focus: string | null,
    override: Provider | null, auto: boolean): Promise<string>;
}

type StrategyInput = { gate: GateDTO; worker: AgentDTO; lead: AgentDTO; leadHead: string; comment: string | null };
type StrategyResult =
  | { ok: true; kind: 'local'; commit: string; actualBase: string; baseMoved: boolean }
  | { ok: true; kind: 'pull_request'; pr: PullRequestDTO }
  | { ok: false; reason: string; conflicts: string[] };

/** The approval side effect is intentionally one seam: MergeService validates the immutable snapshot, then delegates. */
export interface MergeStrategy {
  readonly name: MergeStrategyName;
  validate(input: StrategyInput): Promise<string | null>;
  execute(input: StrategyInput): Promise<StrategyResult>;
}

export class MergeService {
  constructor(private context: MergeContext) { }

  private strategy(name: MergeStrategyName): MergeStrategy {
    const { git, pullRequests, store } = this.context.deps;
    const branchMoved = async (input: StrategyInput) => {
      const reviewed = input.gate.snapshot!.baseBranch;
      if (reviewed === undefined) return null;
      const current = await git.currentBranch(input.lead.cwd);
      return current === reviewed ? null
        : `the lead branch changed from ${reviewed || '(detached HEAD)'} to ${current || '(detached HEAD)'} after review`;
    };
    if (name === 'local') return {
      name,
      validate: async (input) => {
        const moved = await branchMoved(input);
        if (moved) return moved;
        return await git.isAncestor(input.lead.cwd, input.gate.snapshot!.leadHead, input.leadHead)
          ? null : 'the lead branch diverged from the reviewed head';
      },
      execute: async ({ gate, worker, lead, leadHead }) => {
        const snapshot = gate.snapshot!;
        try {
          const result = await git.merge(lead.cwd, snapshot.workerHead, `coagent: merge ${worker.branch} (${worker.role} ${worker.id})`, leadHead);
          return result.ok ? { ...result, kind: 'local' as const } : result;
        }
        catch (e) { return { ok: false, reason: (e as Error).message.split('\n')[0] || 'git merge failed', conflicts: [] }; }
      },
    };
    return {
      name,
      validate: branchMoved,
      execute: async ({ gate, worker, lead }) => {
        const snapshot = gate.snapshot!;
        const review = gate.snapshot?.reviews?.at(-1);
        const summary = worker.result?.trim() || `Changes from ${worker.id}`;
        const title = summary.split('\n')[0].slice(0, 120);
        const verdict = review ? `Review round ${review.round}: ${review.verdict ?? review.status}` : 'Review: skipped by the lead';
        const body = `${summary}\n\n${verdict}\n\nReviewed commit: ${snapshot.workerHead}\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)`;
        const recorded = store.pullRequest(worker.id);
        const existing = recorded?.state?.toUpperCase() === 'OPEN' ? recorded : null;
        try {
          const pr = await pullRequests!.publish({ cwd: lead.cwd, branch: worker.branch!, headSha: snapshot.workerHead,
            mergeBase: snapshot.mergeBase, title, body, workerId: worker.id, existing,
            assertOwner: () => store.assertOwner() });
          store.savePullRequest(pr);
          return { ok: true, kind: 'pull_request', pr };
        } catch (e) { return { ok: false, reason: (e as Error).message, conflicts: [] }; }
      },
    };
  }

  async decideGate(gateId: number, approve: boolean, comment: string | null): Promise<GateDTO> {
    const { store, git } = this.context.deps;
    const gate = store.gate(gateId) ?? fail(`No gate #${gateId}`);
    if (gate.status !== 'pending') fail(`Gate #${gateId} is already ${gate.status}.`, 409);
    const run = store.run(gate.runId)!;
    if (!this.context.runOpen(run.id)) fail('This run has ended.', 409);
    const lead = run.leadAgentId;
    const already = () => fail(`Gate #${gateId} is already ${store.gate(gateId)!.status}.`, 409);
    const fb = comment ? `\n\nUser comment: ${comment}` : '';

    if (gate.kind === 'session_access') {
      store.transaction(() => {
        if (!store.decideGate(gate.id, approve ? 'approved' : 'rejected', comment)) already();
        const meta = store.getJson<{ callerAppSessionId?: string; targetAppSessionId?: string; action?: 'read' | 'send' } | null>(`sessionAccessMeta:${gate.id}`, null);
        if (approve && meta?.callerAppSessionId && meta?.targetAppSessionId && meta?.action) {
          store.setJson(`sessionAccessGrant:${meta.callerAppSessionId}:${meta.targetAppSessionId}:${meta.action}`, {
            gateId: gate.id,
            expiresAt: this.context.now() + 15 * 60_000,
          });
        }
        store.addEvent(run.id, null, 'gate_decided', { gate: gate.id, kind: 'session_access', status: approve ? 'approved' : 'rejected', comment });
        const actionTool = meta?.action === 'send' ? 'send_to_session' : 'read_session';
        store.addMessage(run.id, null, lead, 'gate', approve
          ? `The user APPROVED cross-session ${meta?.action ?? 'access'} for session ${meta?.targetAppSessionId ?? '(unknown)'} (gate #${gate.id}). Retry ${actionTool} now.${fb}`
          : `The user REJECTED cross-session ${meta?.action ?? 'access'} for session ${meta?.targetAppSessionId ?? '(unknown)'} (gate #${gate.id}).${fb}`,
        gate.id);
      });
    } else if (gate.kind === 'budget') {
      const delegation = store.transaction(() => {
        if (!store.decideGate(gate.id, approve ? 'approved' : 'rejected', comment)) already();
        const delegation = store.delegationRequestForGate(gate.id);
        // A bound delegation is authorised by its own approved gate; only unbound gates grant the shared one-shot override.
        if (approve && !delegation) store.grantBudgetSpawnOverride(run.id);
        if (!approve && delegation) store.updateDelegationRequest(delegation.requestId, 'rejected', { error: comment ?? 'user rejected budget approval' });
        store.addEvent(run.id, null, 'gate_decided', { gate: gate.id, kind: 'budget', status: approve ? 'approved' : 'rejected', comment });
        return delegation;
      });
      if (approve && delegation) await this.context.spawnDelegation(delegation.requestId);
      const latest = delegation ? store.delegationRequest(delegation.requestId) : null;
      store.addMessage(run.id, null, lead, 'gate', approve
        ? delegation
          ? `The user APPROVED delegation ${delegation.requestId} over budget (gate #${gate.id}); status is ${latest?.status}${latest?.agentId ? ` (${latest.agentId})` : ''}.${fb}`
          : `The user APPROVED one spawn over budget (gate #${gate.id}). Retry the spawn or handoff now; this approval is consumed once.${fb}`
        : `The user REJECTED spawning over budget (gate #${gate.id}).${fb}`, gate.id);
    } else if (gate.kind === 'plan') {
      // Decision, run kind/plan status and the lead's notice commit together so a crash cannot strand an upgrade.
      store.transaction(() => {
        if (!store.decideGate(gate.id, approve ? 'approved' : 'rejected', comment)) already();
        const current = store.run(run.id)!;
        const upgrading = current.kind === 'adhoc' && current.upgradeStatus === 'pending';
        if (upgrading) {
          store.setRunKind(run.id, approve ? 'planned' : 'adhoc', 'none');
          store.setPlanStatus(run.id, approve ? 'approved' : 'none');
        } else store.setPlanStatus(run.id, approve ? 'approved' : 'rejected');
        store.addEvent(run.id, null, 'gate_decided', { gate: gate.id, kind: 'plan', status: approve ? 'approved' : 'rejected', comment });
        store.addMessage(run.id, null, lead, 'gate', approve
          ? `The user APPROVED your plan (gate #${gate.id}).${fb}\n\nProceed: spawn_agent for each sub-task, then wait_for_agents.`
          : upgrading
            ? `The user REJECTED the upgrade plan (gate #${gate.id}).${fb}\n\nThe run remains ad-hoc; continue with delegate or submit_plan again.`
            : `The user REJECTED your plan (gate #${gate.id}).${fb}\n\nRevise it and call submit_plan again.`, gate.id);
      });
    } else {
      const workerId = gate.subjectAgent!;
      const leadAgent = store.agent(lead)!;
      if (!approve) {
        await this.withLeadRepo(leadAgent, async () => {
          if (!store.decideGate(gate.id, 'rejected', comment)) already();
          store.addEvent(run.id, null, 'gate_decided', { gate: gate.id, kind: 'merge', subject: workerId, status: 'rejected', comment });
          store.addMessage(run.id, null, lead, 'gate', `The user REJECTED merging ${workerId} (gate #${gate.id}).${fb}`, gate.id);
        });
      } else {
        const expire = (reason: string) => {
          if (!store.decideGate(gate.id, 'expired', comment)) return; // decided meanwhile: that decision stands
          store.addEvent(run.id, null, 'gate_decided', { gate: gate.id, kind: 'merge', subject: workerId, status: 'expired', reason, comment });
          store.addMessage(run.id, null, lead, 'gate',
            `The merge gate for ${workerId} (#${gate.id}) EXPIRED because ${reason}. `
            + `Nothing was merged; call request_merge again to review the current code.${fb}`, gate.id);
        };
        const snapshot = gate.snapshot;
        if (!snapshot) {
          expire('it was created before code snapshots were recorded');
          this.context.kick();
          return store.gate(gate.id)!;
        }
        await this.withLeadRepo(leadAgent, async () => {
          // A second concurrent approval, or endRun, can have got this lock first; honor whatever happened then.
          if (store.gate(gate.id)?.status !== 'pending') return;
          if (!this.context.runOpen(run.id)) return;
          const w = store.agent(workerId); // re-read under the lock (end_agent may have run first)
          if (!w || GONE.has(w.status)) { expire(`${workerId} is ${w?.status ?? 'gone'}`); return; }
          if (!w.branch || !w.worktreePath) { expire('the worker branch or worktree is missing'); return; }
          if (this.context.workerInFlight(w.id)) fail(`${w.id} is still running; wait for it to finish before merging.`);
          let dirty: string;
          try { dirty = await git.status(w.worktreePath); } catch { expire('the worker branch or worktree is missing'); return; }
          if (dirty) { expire('worker has uncommitted changes'); return; }
          let workerHead: string;
          try { workerHead = await git.resolve(leadAgent.cwd, w.branch); } catch { expire('the worker branch or worktree is missing'); return; }
          const leadHead = await git.head(leadAgent.cwd);
          if (workerHead !== snapshot.workerHead) { expire('the worker branch moved after review'); return; }
          const strategyName = gate.mergeStrategy ?? run.mergeStrategy ?? 'local';
          const strategy = this.strategy(strategyName);
          const input = { gate, worker: w, lead: leadAgent, leadHead, comment };
          const invalid = await strategy.validate(input);
          if (invalid) { expire(invalid); return; }
          store.assertOwner();
          const res = await strategy.execute(input);
          const status = res.ok ? 'approved' : 'failed';
          if (!store.decideGate(gate.id, status, comment)) this.context.log('merge gate decided while merging', { runId: run.id, gate: gate.id });
          store.addEvent(run.id, null, 'gate_decided', res.ok
            ? { gate: gate.id, kind: 'merge', subject: w.id, status, comment }
            : { gate: gate.id, kind: 'merge', subject: w.id, status, reason: res.reason, comment });
          store.addEvent(run.id, w.id, 'merge', res.ok
            ? res.kind === 'local'
              ? { ok: true, strategy: strategyName, commit: res.commit, branch: w.branch, snapshot: snapshot.workerHead, baseMoved: res.baseMoved, actualBase: res.actualBase }
              : { ok: true, strategy: strategyName, pr: res.pr.url, number: res.pr.number, branch: w.branch, snapshot: snapshot.workerHead }
            : { ok: false, reason: res.reason, conflicts: res.conflicts, branch: w.branch, snapshot: snapshot.workerHead });
          if (res.ok && res.kind === 'local') {
            let removed = true;
            store.transaction(() => {
              store.updateAgent(w.id, { status: 'merged' });
              store.cancelQueued(w.id);
            });
            await git.removeWorktree(w.worktreePath).catch((e) => {
              removed = false;
              this.context.log('worktree remove failed', { runId: run.id, agentId: w.id, error: e });
            });
            if (removed) store.updateAgent(w.id, { worktreePath: null });
            const raceWarning = res.baseMoved
              ? ` WARNING: the lead HEAD changed during merge (expected ${leadHead.slice(0, 10)}, actual base ${res.actualBase.slice(0, 10)}); inspect the merge before continuing.`
              : '';
            store.addMessage(run.id, null, lead, 'gate',
              `The user approved the merge of ${w.id}; merged reviewed commit ${snapshot.workerHead.slice(0, 10)} as ${res.commit.slice(0, 10)}. `
              + `${removed ? 'Its worktree was removed' : 'Its worktree was kept because cleanup failed'}; the branch is kept.${raceWarning}${fb}`, gate.id);
          } else if (res.ok) {
            store.addMessage(run.id, null, lead, 'gate',
              `The user approved publishing ${w.id}; PR #${res.pr.number} is open at ${res.pr.url}. `
              + `Reviewed commit ${res.pr.headSha.slice(0, 10)} targets ${res.pr.base}. It will not be merged automatically; call pr_status to refresh checks and merged state.${fb}`, gate.id);
          } else {
            store.addMessage(run.id, null, lead, 'gate',
              `The user approved ${strategyName === 'pull_request' ? 'publishing a PR for' : 'the merge of'} ${w.id}, but the ${strategyName === 'pull_request' ? 'PR publication' : 'merge'} FAILED: ${res.reason}.`
              + (res.conflicts.length ? `\nConflicting files:\n${res.conflicts.map((f) => `- ${f}`).join('\n')}` : '')
              + `\n${strategyName === 'pull_request' ? 'No PR database state was recorded' : 'The merge was aborted; nothing changed'}. Resolve it (e.g. send ${w.id} rework to rebase onto your branch, `
              + `or merge ${w.branch} yourself), then request_merge again.${fb}`, gate.id);
          }
        });
      }
    }
    this.context.kick();
    return store.gate(gate.id)!;
  }

  async sendGateToReview(gateId: number): Promise<{ gate: GateDTO; text: string }> {
    const { store } = this.context.deps;
    const gate = store.gate(gateId) ?? fail(`No gate #${gateId}`);
    const run = store.run(gate.runId) ?? fail(`No run ${gate.runId}`);
    if (gate.kind !== 'merge' || gate.status !== 'pending' || !gate.unreviewed || run.kind !== 'adhoc') {
      fail('Only a pending, unreviewed ad-hoc merge gate can be sent for review.', 409);
    }
    const worker = gate.subjectAgent ?? fail('Merge gate has no worker.');
    const lead = store.agent(run.leadAgentId)!;
    const text = await this.withLeadRepo(lead, async () => {
      const currentGate = store.gate(gate.id);
      const currentWorker = store.agent(worker);
      if (currentGate?.status !== 'pending' || !currentWorker || GONE.has(currentWorker.status)) {
        fail(`Gate #${gate.id} or worker ${worker} is no longer reviewable.`, 409);
      }
      if (!store.decideGate(gate.id, 'expired', 'sent for review')) fail(`Gate #${gate.id} was already decided.`, 409);
      try {
        const started = await this.context.requestReview(run.id, lead, worker, 'Review this ad-hoc writer before merge.', gate.reviewProvider ?? null, false);
        store.addEvent(run.id, null, 'gate_decided', { gate: gate.id, kind: 'merge', subject: worker, status: 'expired', reason: 'sent for review' });
        return started;
      } catch (error) {
        const latestWorker = store.agent(worker);
        if (latestWorker && !GONE.has(latestWorker.status) && latestWorker.status !== 'merged') store.reopenGate(gate.id, 'sent for review');
        throw error;
      }
    });
    this.context.kick();
    return { gate: store.gate(gate.id)!, text };
  }

  /** Rejects a pending merge gate with human inline diff comments and sends structured rework straight to the worker. */
  async requestGateChanges(
    gateId: number,
    rawComments: unknown,
    rawSummary: unknown = null,
  ): Promise<{ gate: GateDTO; round: number; findingsCount: number }> {
    const { store } = this.context.deps;
    if (!Array.isArray(rawComments) || rawComments.length === 0) return fail('At least one inline comment is required.', 400);
    if (rawComments.length > 50) return fail('At most 50 inline comments are allowed per request.', 400);
    const findings: ReviewFinding[] = rawComments.map((item: unknown, i: number) => {
      if (!item || typeof item !== 'object') return fail(`comments[${i}] must be an object.`, 400);
      const c = item as Record<string, unknown>;
      const file = str(c.file, `comments[${i}].file`).slice(0, 500);
      const comment = str(c.comment, `comments[${i}].comment`).slice(0, 2_000);
      const line = c.line === undefined || c.line === null ? null : Number(c.line);
      if (line !== null && (!Number.isInteger(line) || line < 1)) return fail(`comments[${i}].line must be a positive integer.`, 400);
      const severity = typeof c.severity === 'string' && c.severity.trim() ? c.severity.trim().slice(0, 80) : 'major';
      return { severity, file, line, problem: comment, fix: comment };
    });
    const summary = typeof rawSummary === 'string' && rawSummary.trim() ? rawSummary.trim().slice(0, 2_000) : null;

    const gate = store.gate(gateId) ?? fail(`No gate #${gateId}`, 404);
    const run = store.run(gate.runId) ?? fail(`No run ${gate.runId}`, 404);
    if (!this.context.runOpen(run.id)) return fail('This run has ended.', 409);
    if (gate.kind !== 'merge' || gate.status !== 'pending') return fail('Only a pending merge gate can request changes.', 409);
    const workerId = gate.subjectAgent ?? fail('Merge gate has no worker.', 409);
    const lead = store.agent(run.leadAgentId)!;

    const round = await this.withLeadRepo(lead, async () => {
      return store.transaction(() => {
        if (!this.context.runOpen(run.id)) return fail('This run has ended.', 409);
        const curGate = store.gate(gate.id);
        if (!curGate || curGate.status !== 'pending') return fail(`Gate #${gate.id} was already decided.`, 409);
        const curWorker = store.agent(workerId);
        if (!curWorker || GONE.has(curWorker.status)) return fail(`Worker ${workerId} is ${curWorker?.status ?? 'missing'} and cannot receive rework.`, 409);

        const nextRound = (store.latestReview(run.id, workerId)?.round ?? 0) + 1;
        const reviewId = store.addReview(run.id, workerId, nextRound, null, curWorker.provider, curGate.snapshot?.workerHead ?? '', 'pending');
        store.decideReview(reviewId, 'blocked', 'block', findings);

        const countLabel = `${findings.length} inline comment${findings.length === 1 ? '' : 's'}`;
        const gateComment = summary ? `${summary} (${countLabel})` : `Requested changes (${countLabel})`;
        if (!store.decideGate(gate.id, 'rejected', gateComment)) fail(`Gate #${gate.id} was already decided.`, 409);

        store.addEvent(run.id, null, 'gate_decided', {
          gate: gate.id, kind: 'merge', subject: workerId, status: 'rejected', comment: gateComment,
          reviewRound: nextRound, inlineComments: findings.length,
        });
        const reworkBody = summary
          ? `${reworkMessage(nextRound, findings)}\n\nUser summary: ${summary}`
          : reworkMessage(nextRound, findings);
        store.addMessage(run.id, null, workerId, 'message', reworkBody);
        store.addMessage(run.id, null, run.leadAgentId, 'gate',
          `The user requested changes on ${workerId} (gate #${gate.id}, ${countLabel}) and sent structured rework (review round ${nextRound}) directly to ${workerId}. Wait for ${workerId} to address the comments and call report_result again.${summary ? `\nSummary: ${summary}` : ''}`,
          gate.id);
        return nextRound;
      });
    });
    this.context.kick();
    return { gate: store.gate(gate.id)!, round, findingsCount: findings.length };
  }

  gateDiff(gateId: number) {
    const gate = this.context.deps.store.gate(gateId) ?? fail(`No gate #${gateId}`);
    const patch = this.context.deps.store.gatePatch(gateId) ?? fail(`Gate #${gateId} has no code snapshot.`);
    return { gate: gate.id, diff: patch.diff, truncated: patch.diffTruncated };
  }

  async prStatus(workerId: string): Promise<PullRequestDTO> {
    const { store, git, pullRequests } = this.context.deps;
    const worker = store.agent(workerId) ?? fail(`No worker ${workerId}`);
    const run = store.run(worker.runId)!;
    const lead = store.agent(run.leadAgentId)!;
    const existing = store.pullRequest(workerId) ?? fail(`${workerId} has no published pull request.`);
    const pr = await pullRequests!.status(lead.cwd, existing);
    store.savePullRequest(pr);
    if (pr.state?.toUpperCase() === 'MERGED' && worker.status !== 'merged'
      && pr.observedHeadSha === pr.headSha) await this.withLeadRepo(lead, async () => {
      let current = store.agent(workerId);
      const recorded = store.pullRequest(workerId);
      if (!current || GONE.has(current.status) || !recorded || recorded.headSha !== pr.headSha) return;
      if (this.context.workerInFlight(current.id) || store.pendingCount(current.id) > 0 || store.pendingGate(run.id, 'merge', current.id)) return;
      if (!current.branch || await git.resolve(lead.cwd, current.branch).catch(() => null) !== pr.headSha) return;
      // git.resolve yielded: a queued rework could have started meanwhile. Re-read immediately before the synchronous
      // terminal transition; once status is merged, delivery refuses new work and queued messages are cancelled.
      current = store.agent(workerId);
      if (!current || GONE.has(current.status) || this.context.workerInFlight(current.id) || store.pendingCount(current.id) > 0
        || store.pendingGate(run.id, 'merge', current.id) || current.branch !== worker.branch) return;
      store.transaction(() => { store.updateAgent(current.id, { status: 'merged' }); store.cancelQueued(current.id); });
      let removed = false;
      if (current.worktreePath) {
        removed = await git.removeWorktree(current.worktreePath).then(() => true).catch((e) => {
          this.context.log('worktree remove failed after remote merge', { runId: run.id, agentId: current.id, error: e }); return false;
        });
        if (removed) store.updateAgent(current.id, { worktreePath: null });
      }
      store.addEvent(run.id, current.id, 'merge', { ok: true, strategy: 'pull_request', remoteMerged: true, pr: pr.url, number: pr.number });
    });
    return pr;
  }

  /** Runs `fn` under the process-wide lock of the lead's repository (no lock if that repository is gone). */
  async withLeadRepo<T>(lead: AgentDTO, fn: () => Promise<T>): Promise<T> {
    const key = await this.context.deps.git.commonDir(lead.cwd).catch(() => null);
    return key ? withRepoMutex(key, fn) : fn();
  }

  /** User-requested cleanup, deliberately separate from endRun: branches are never removed automatically. */
  async deleteMergedBranches(runId: string, byAgentId: string) {
    const { store, git } = this.context.deps;
    const run = store.run(runId) ?? fail(`No run ${runId}`);
    if (byAgentId !== run.leadAgentId) fail(`Only the lead (${run.leadAgentId}) can delete run branches.`, 403);
    const lead = store.agent(run.leadAgentId)!;
    const deleted: { agentId: string; branch: string; }[] = [];
    const skipped: { agentId: string; branch: string; reason: string; }[] = [];
    const repoKey = await git.commonDir(lead.cwd);
    await withRepoMutex(repoKey, async () => {
      const head = await git.head(lead.cwd);
      for (const worker of store.agents(run.id).filter((a) => a.branch)) {
        const branch = worker.branch!;
        if (worker.status !== 'merged') {
          skipped.push({ agentId: worker.id, branch, reason: worker.status === 'ended' ? 'worker ended without being merged' : 'worker is not merged' });
          continue;
        }
        let tip: string;
        try { tip = await git.resolve(lead.cwd, branch); } catch {
          skipped.push({ agentId: worker.id, branch, reason: 'branch does not exist' });
          continue;
        }
        if (!(await git.isAncestor(lead.cwd, tip, head))) {
          skipped.push({ agentId: worker.id, branch, reason: 'branch is not fully merged into the lead HEAD' });
          continue;
        }
        const result = await git.deleteBranch(lead.cwd, branch);
        if (result.ok) deleted.push({ agentId: worker.id, branch });
        else skipped.push({ agentId: worker.id, branch, reason: result.reason });
      }
    });
    store.addEvent(run.id, byAgentId, 'branches_deleted', { deleted, skipped });
    return { deleted, skipped };
  }
}

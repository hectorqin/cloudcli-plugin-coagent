/** Merge gates, immutable snapshots, repository locking, merge decisions, and branch cleanup. */
import type { AgentDTO, GateDTO } from '../shared/protocol.js';
import { fail, withRepoMutex } from './helpers.js';
import type { BaseFeatureContext } from './feature.js';
import { GONE } from './constants.js';

export interface MergeContext extends BaseFeatureContext {
  kick(): void;
  runOpen(runId: string): boolean;
  workerInFlight(agentId: string): boolean;
}

export class MergeService {
  constructor(private context: MergeContext) { }

  async decideGate(gateId: number, approve: boolean, comment: string | null): Promise<GateDTO> {
    const { store, git } = this.context.deps;
    const gate = store.gate(gateId) ?? fail(`No gate #${gateId}`);
    if (gate.status !== 'pending') fail(`Gate #${gateId} is already ${gate.status}.`, 409);
    const run = store.run(gate.runId)!;
    if (!this.context.runOpen(run.id)) fail('This run has ended.', 409);
    const lead = run.leadAgentId;
    const already = () => fail(`Gate #${gateId} is already ${store.gate(gateId)!.status}.`, 409);
    const fb = comment ? `\n\nUser comment: ${comment}` : '';

    if (gate.kind === 'plan') {
      if (!store.decideGate(gate.id, approve ? 'approved' : 'rejected', comment)) already();
      store.setPlanStatus(run.id, approve ? 'approved' : 'rejected');
      store.addEvent(run.id, null, 'gate_decided', { gate: gate.id, kind: 'plan', status: approve ? 'approved' : 'rejected', comment });
      store.addMessage(run.id, null, lead, 'gate', approve
        ? `The user APPROVED your plan (gate #${gate.id}).${fb}\n\nProceed: spawn_agent for each sub-task, then wait_for_agents.`
        : `The user REJECTED your plan (gate #${gate.id}).${fb}\n\nRevise it and call submit_plan again.`, gate.id);
    } else {
      const workerId = gate.subjectAgent!;
      if (!approve) {
        if (!store.decideGate(gate.id, 'rejected', comment)) already();
        store.addEvent(run.id, null, 'gate_decided', { gate: gate.id, kind: 'merge', subject: workerId, status: 'rejected', comment });
        store.addMessage(run.id, null, lead, 'gate', `The user REJECTED merging ${workerId} (gate #${gate.id}).${fb}`, gate.id);
      } else {
        const leadAgent = store.agent(lead)!;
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
          if (!(await git.isAncestor(leadAgent.cwd, snapshot.leadHead, leadHead))) {
            expire('the lead branch diverged from the reviewed head'); return;
          }
          // The gate stays pending while git merges (every competing decision waits for this lock). It is approved
          // only if the merge landed; a merge that fails or throws leaves it 'failed', and the lead is told either way.
          let res: Awaited<ReturnType<typeof git.merge>>;
          try {
            store.assertOwner();
            res = await git.merge(leadAgent.cwd, snapshot.workerHead, `coagent: merge ${w.branch} (${w.role} ${w.id})`, leadHead);
          } catch (e) {
            res = { ok: false, reason: (e as Error).message.split('\n')[0] || 'git merge failed', conflicts: [] };
          }
          const status = res.ok ? 'approved' : 'failed';
          if (!store.decideGate(gate.id, status, comment)) this.context.log('merge gate decided while merging', { runId: run.id, gate: gate.id });
          store.addEvent(run.id, null, 'gate_decided', res.ok
            ? { gate: gate.id, kind: 'merge', subject: w.id, status, comment }
            : { gate: gate.id, kind: 'merge', subject: w.id, status, reason: res.reason, comment });
          store.addEvent(run.id, w.id, 'merge', res.ok
            ? { ok: true, commit: res.commit, branch: w.branch, snapshot: snapshot.workerHead, baseMoved: res.baseMoved, actualBase: res.actualBase }
            : { ok: false, reason: res.reason, conflicts: res.conflicts, branch: w.branch, snapshot: snapshot.workerHead });
          if (res.ok) {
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
          } else {
            store.addMessage(run.id, null, lead, 'gate',
              `The user approved merging ${w.id}, but the merge FAILED: ${res.reason}.`
              + (res.conflicts.length ? `\nConflicting files:\n${res.conflicts.map((f) => `- ${f}`).join('\n')}` : '')
              + `\nThe merge was aborted; nothing changed. Resolve it (e.g. send ${w.id} rework to rebase onto your branch, `
              + `or merge ${w.branch} yourself), then request_merge again.${fb}`, gate.id);
          }
        });
      }
    }
    this.context.kick();
    return store.gate(gate.id)!;
  }

  gateDiff(gateId: number) {
    const gate = this.context.deps.store.gate(gateId) ?? fail(`No gate #${gateId}`);
    const patch = this.context.deps.store.gatePatch(gateId) ?? fail(`Gate #${gateId} has no code snapshot.`);
    return { gate: gate.id, diff: patch.diff, truncated: patch.diffTruncated };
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

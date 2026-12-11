import type { AgentDTO, Provider, ResultDeliveryPolicy, WorkerConfig } from '../shared/protocol.js';
import { fail, firstLine } from './helpers.js';
import { MAX_WORKERS } from './constants.js';
import type { BaseFeatureContext } from './feature.js';
import type { ProvisionResult } from './worktree-setup.js';

export const BUILTIN_ROLES = ['helper', 'planner', 'reviewer', 'coder', 'tester'] as const;
export const roleWritable = (role: string) => role === 'coder' || role === 'tester';

export interface SpawnContext extends BaseFeatureContext {
  deliver(agentId: string): void;
  providerCapError(runId: string, provider: Provider): string | null;
  consumeBudgetSpawnAuthorization(runId: string): void;
  runOpen(runId: string): boolean;
  slotHolders(runId: string): AgentDTO[];
  uniqueId(prefix: string, taken: (id: string) => boolean): string;
  provisionWorktree?(input: { leadRepo: string; worktreePath: string; runId: string; agentId: string; slotIndex: number }): Promise<ProvisionResult>;
}

export interface SpawnInput {
  runId: string; lead: AgentDTO; role: string; provider: Provider; task: string; config: WorkerConfig;
  writable: boolean; resultDeliveryPolicy?: ResultDeliveryPolicy; replyToAgentId?: string | null;
  requestId?: string; consumeBudget?: boolean;
}

/** Shared, compensating worker creation used by planned spawn and ad-hoc delegation. */
export class SpawnService {
  constructor(private context: SpawnContext) {}

  async spawn(input: SpawnInput): Promise<AgentDTO> {
    const { store, git } = this.context.deps;
    const full = () => {
      const used = this.context.slotHolders(input.runId);
      if (used.length >= MAX_WORKERS) fail(`Worker limit reached (${MAX_WORKERS} in use: ${used.map((x) => `${x.id} ${x.status}`).join(', ')}).`);
    };
    full();
    const capped = this.context.providerCapError(input.runId, input.provider);
    if (capped) fail(capped, 409);
    const id = this.context.uniqueId(input.role, (x) => !!store.agent(x));
    let cwd = input.lead.cwd, branch: string | null = null, worktreePath: string | null = null;
    let provision: ProvisionResult | null = null;
    const operationId = `spawn:${id}`;
    if (input.writable) {
      let created = false;
      let persistenceFailure: unknown = null;
      let provisionFailure: unknown = null;
      let cleaned = false;
      try {
        store.assertOwner();
        const planned = await git.worktreePlan(input.lead.cwd, input.runId, id);
        store.addOperation(operationId, 'spawn_worktree', { agentId: id, repo: planned.repo, worktreePath: planned.worktreePath, branch: planned.branch });
        store.assertOwner();
        ({ worktreePath, branch } = await git.createWorktree(input.lead.cwd, input.runId, id));
        created = true;
        try { store.setOperationState(operationId, 'created'); } catch (error) { persistenceFailure = error; throw error; }
        if (this.context.provisionWorktree) {
          const slotIndex = Math.min(MAX_WORKERS, Math.max(1, this.context.slotHolders(input.runId).length + 1));
          try {
            provision = await this.context.provisionWorktree({
              leadRepo: input.lead.cwd, worktreePath, runId: input.runId, agentId: id, slotIndex,
            });
          } catch (error) {
            provisionFailure = error;
            throw error;
          }
        }
        cwd = worktreePath;
      } catch (error) {
        if (created && worktreePath && branch) {
          cleaned = await git.discardWorktree(input.lead.cwd, worktreePath, branch).then(() => true).catch(() => false);
        }
        // No worktree was created, or the exact worktree was removed: there is no orphan to recover.
        // If cleanup failed, retain the operation so startup recovery can find it.
        if (!created || cleaned) store.completeOperation(operationId);
        if (persistenceFailure) fail(`Could not persist the new ${input.role} worktree: ${firstLine(persistenceFailure)}`);
        if (provisionFailure) fail(`Could not provision the new ${input.role} worktree: ${(provisionFailure as Error).message}`);
        fail(`Could not create a worktree for the ${input.role}: ${firstLine(error)}`);
      }
    }
    try {
      store.transaction(() => {
        if (!this.context.runOpen(input.runId)) fail('This run has ended.');
        full();
        const cap = this.context.providerCapError(input.runId, input.provider);
        if (cap) fail(cap, 409);
        if (input.consumeBudget !== false) this.context.consumeBudgetSpawnAuthorization(input.runId);
        store.createAgent({ id, runId: input.runId, role: input.role, provider: input.provider, cwd, branch, worktreePath,
          status: 'starting', task: input.task, ...input.config, writable: input.writable,
          resultDeliveryPolicy: input.resultDeliveryPolicy ?? 'batch', replyToAgentId: input.replyToAgentId ?? input.lead.id });
        store.addEvent(input.runId, id, 'spawned', { by: input.lead.id, role: input.role, provider: input.provider, branch,
          requestId: input.requestId,
          ...(provision && (provision.copied.length || provision.symlinked.length || provision.setupRan || provision.warnings.length)
            ? { provision } : {}) });
        store.addMessage(input.runId, input.lead.id, id, 'message', input.task);
        if (input.requestId) store.updateDelegationRequest(input.requestId, 'spawned', { agentId: id });
      });
    } catch (error) {
      if (worktreePath && branch) {
        const cleaned = await git.discardWorktree(input.lead.cwd, worktreePath, branch).then(() => true).catch((cleanupError) => {
          this.context.log('spawn compensation failed; operation retained', { operationId, worktreePath, branch, error: cleanupError });
          return false;
        });
        if (cleaned) store.completeOperation(operationId);
      }
      throw error;
    }
    if (worktreePath) store.completeOperation(operationId);
    this.context.deliver(id);
    return store.agent(id)!;
  }
}

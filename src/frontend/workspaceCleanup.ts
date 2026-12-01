import type { AgentDTO, RunDetailDTO } from '../shared/protocol.js';

export type CleanupTarget = { kind: 'project' | 'session'; value: string };
export type WorkspaceCleanupStatus = 'archived' | 'deleted';
export type WorkspaceCleanupFailure = { kind: 'project' | 'session'; target: string; action: 'archive' | 'delete'; error: string };

/** Browser-side POSIX normalization; CloudCLI project paths are absolute filesystem paths. */
function normalizedPath(value: string): string {
  const absolute = value.startsWith('/');
  const parts: string[] = [];
  for (const part of value.replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return `${absolute ? '/' : ''}${parts.join('/')}` || (absolute ? '/' : '.');
}

/** Defense in depth before calling destructive host project APIs. */
export function safeWorkerProject(agent: AgentDTO, run: RunDetailDTO): string | null {
  if (agent.id === run.run.leadAgentId || !agent.branch
    || (run.run.status !== 'ended' && agent.status !== 'merged' && agent.status !== 'ended')) return null;
  const worker = normalizedPath(agent.cwd);
  const repo = normalizedPath(run.run.projectPath);
  const lead = normalizedPath(run.agents.find((a) => a.id === run.run.leadAgentId)?.cwd ?? run.run.projectPath);
  if (worker === repo || worker === lead) return null;
  const container = `${repo.replace(/\/$/, '')}-worktrees/`;
  return worker.startsWith(container) && worker.length > container.length ? worker : null;
}

export function safeWorkerSession(agent: AgentDTO, run: RunDetailDTO): string | null {
  if (agent.id === run.run.leadAgentId || agent.branch
    || (run.run.status !== 'ended' && !['reported', 'idle', 'ended'].includes(agent.status))) return null;
  const leadSession = run.agents.find((a) => a.id === run.run.leadAgentId)?.appSessionId;
  return agent.appSessionId && agent.appSessionId !== leadSession ? agent.appSessionId : null;
}

export function cleanupTarget(agent: AgentDTO, run: RunDetailDTO): CleanupTarget | null {
  const project = safeWorkerProject(agent, run);
  if (project) return { kind: 'project', value: project };
  const session = safeWorkerSession(agent, run);
  return session ? { kind: 'session', value: session } : null;
}

/** Persisted cleanup outcome for this worker's current target. Deletion is terminal even if a later stale archive event exists. */
export function recordedCleanupStatus(agent: AgentDTO, run: RunDetailDTO): WorkspaceCleanupStatus | null {
  const target = cleanupTarget(agent, run);
  if (!target) return null;
  const fact = run.facts?.cleanup[`${agent.id}:${target.kind}`];
  if (fact) return fact;
  const events = run.events.filter((event) => event.agentId === agent.id && event.data.kind === target.kind);
  if (events.some((event) => event.type === 'workspace_deleted')) return 'deleted';
  return events.some((event) => event.type === 'workspace_archived') ? 'archived' : null;
}

/** Latest failed cleanup for this target, unless a later success cleared it. */
export function recordedCleanupFailure(agent: AgentDTO, run: RunDetailDTO): WorkspaceCleanupFailure | null {
  const target = cleanupTarget(agent, run);
  if (!target) return null;
  const fact = run.facts?.cleanupFailures?.[`${agent.id}:${target.kind}`];
  if (fact && fact.target === target.value) return fact;
  let failure: WorkspaceCleanupFailure | null = null;
  for (const event of run.events) {
    if (event.agentId !== agent.id || event.data.kind !== target.kind) continue;
    if (event.type === 'workspace_archived' || event.type === 'workspace_deleted') failure = null;
    else if (event.type === 'workspace_cleanup_failed' && event.data.target === target.value
      && (event.data.action === 'archive' || event.data.action === 'delete') && typeof event.data.error === 'string') {
      failure = { kind: target.kind, target: target.value, action: event.data.action, error: event.data.error };
    }
  }
  return failure;
}


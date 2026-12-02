/** Shared broker policy and timing constants; keep public compatibility exports in broker.ts. */
export const MAX_WORKERS = 4;
export const ANTIGRAVITY_TOS_WARNING = 'Google 条款可能将此用法视为第三方 agent 循环，存在封号风险；建议改用 API key 实例。';
/** Roles that only read. Every other role (including custom ones) writes and gets its own worktree. */
export const READONLY_ROLES = new Set(['planner', 'reviewer']);
export const BACKOFF_MIN = 3_000;
export const BACKOFF_MAX = 60_000;
/** A shim blocked on wait_for_agents/gate_wait polls every few seconds; it holds the lead's inbox while the lease is fresh. */
export const LEASE_MS = 15_000;
/**
 * Lease on a message while a turn carries it. Renewed on every tick while the turn runs in this process, so an
 * expired lease means the process that dispatched it is gone.
 */
export const DISPATCH_LEASE_MS = 120_000;
/** Process ownership of the SQLite state. Heartbeat runs with the normal 3s broker tick. */
export const DB_LEASE_MS = 15_000;
/** How often a worker whose turn outlived a broker restart is re-checked with CloudCLI. */
export const DETACHED_CHECK_MS = 30_000;
/** A run marked ending for this long with no endRun in progress here gets its stop finished by tick(). */
export const ENDING_RETRY_MS = 30_000;
export const FINISHED_STATUSES = new Set(['idle', 'reported', 'merged', 'error', 'ended', 'interrupted']);
/**
 * Statuses that never receive pushed turns: an interrupted worker waits for the lead to decide; a paused one waits for
 * its resume time (messages to it stay queued until then).
 */
export const NO_DELIVERY = new Set(['merged', 'ended', 'interrupted', 'paused']);
/** Statuses the tab's Resume action applies to (a paused worker resumes early). */
export const RESUMABLE = new Set(['paused', 'error', 'interrupted']);
export const GONE = new Set(['ended', 'merged']);
export const ORPHAN_NOTE = 'Their turn may have partially executed (files half-edited, commands run), so their task was NOT '
  + 're-sent automatically.';
/** A worktree endRun kept: the agent may still be writing in it, or the path no longer provably belongs to the run. */
export interface FailedWorktree { agentId: string; path: string; reason: string; }

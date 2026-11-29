/** Shared broker policy and timing constants; keep public compatibility exports in broker.ts. */
export const MAX_WORKERS = 4;
export const READONLY_ROLES = new Set(['planner', 'reviewer']);
export const BACKOFF_MIN = 3_000;
export const BACKOFF_MAX = 60_000;
export const LEASE_MS = 15_000;
export const DISPATCH_LEASE_MS = 120_000;
export const DETACHED_CHECK_MS = 30_000;
export const ENDING_RETRY_MS = 30_000;
export const FINISHED_STATUSES = new Set(['idle', 'reported', 'merged', 'error', 'ended', 'interrupted']);
export const NO_DELIVERY = new Set(['merged', 'ended', 'interrupted', 'paused']);
export const RESUMABLE = new Set(['paused', 'error', 'interrupted']);
export const GONE = new Set(['ended', 'merged']);
export const ORPHAN_NOTE = 'Their turn may have partially executed (files half-edited, commands run), so their task was NOT '
  + 're-sent automatically.';
export interface FailedWorktree { agentId: string; path: string; reason: string; }

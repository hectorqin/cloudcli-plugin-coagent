/** Process-local broker coordination state; persistence remains owned by Store. */
export interface RuntimeState {
  backoff: Map<string, { until: number; ms: number; }>;
  /** Agents whose MCP call is blocked waiting (agent id → lease expiry). Their inbox is not pushed as new turns. */
  leases: Map<string, number>;
  /** Leads currently inside wait_for_agents (for the timeline). */
  waiting: Set<string>;
  /** Whether a wait had at least one unfinished target at its first poll. */
  waitHadUnfinished: Map<string, boolean>;
  inflight: Set<Promise<unknown>>;
  /** Message ids carried by the turn this process is running for an agent. */
  dispatches: Map<string, number[]>;
  /** Workers whose turn outlived a broker restart (still processing in CloudCLI) → next status check time. */
  detached: Map<string, number>;
  /** Turn rows (store `turns`) this process has open. Any other open row was left by a process that is gone. */
  openTurns: Set<number>;
  checkingDetached: boolean;
  /** endRun calls in progress in this process (run id → count): tick() leaves their runs alone. */
  endRunsInProgress: Map<string, number>;
  /** Runs whose stalled stop tick() is finishing right now. */
  finishing: Set<string>;
  /** Workers being handed off right now: no new turn may start for them while their worktree is copied. */
  handingOff: Set<string>;
  /** Same-subject request_review calls currently snapshotting/spawning. */
  reviewing: Set<string>;
  /** Failed automatic handoffs are retried only after a backoff; pausedAt distinguishes a fresh pause episode. */
  autoHandoffFailures: Map<string, { pausedAt: string | null; until: number; notified: boolean }>;
  /** Broker-initiated aborts: suppresses the spurious "The user aborted ..." lead notice when the turn settles. */
  quietAborting: Set<string>;
  /** Running workers currently blocked on a native CloudCLI permission/approval prompt (C6). */
  needsInput: Set<string>;
  /** Timestamp of the last C6 needsInput poll per agent. */
  needsInputCheckedAt: Map<string, number>;
}

export function createRuntimeState(): RuntimeState {
  return {
    backoff: new Map(), leases: new Map(), waiting: new Set(), waitHadUnfinished: new Map(),
    inflight: new Set(), dispatches: new Map(),
    detached: new Map(), openTurns: new Set(), checkingDetached: false,
    endRunsInProgress: new Map(), finishing: new Set(), handingOff: new Set(), reviewing: new Set(),
    autoHandoffFailures: new Map(),
    quietAborting: new Set(), needsInput: new Set(), needsInputCheckedAt: new Map(),
  };
}

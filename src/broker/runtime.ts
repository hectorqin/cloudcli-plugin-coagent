/** Process-local broker coordination state; persistence remains owned by Store. */
export interface RuntimeState {
  /** Delivery owns retry delays, leases, inflight turns, and per-agent dispatch message ids. */
  backoff: Map<string, { until: number; ms: number; }>;
  leases: Map<string, number>;
  waiting: Set<string>;
  inflight: Set<Promise<unknown>>;
  dispatches: Map<string, number[]>;
  /** Lifecycle owns detached sessions/open turn rows and ensures recovery checks do not overlap. */
  detached: Map<string, number>;
  openTurns: Set<number>;
  checkingDetached: boolean;
  /** Lifecycle owns stop/recovery barriers; a run appears in at most one active finishing operation. */
  endRunsInProgress: Map<string, number>;
  finishing: Set<string>;
  /** Lifecycle owns handoff barriers; delivery must never start a turn for a member. */
  handingOff: Set<string>;
  /** Review owns subject snapshot barriers; at most one request_review per subject is active. */
  reviewing: Set<string>;
}

export function createRuntimeState(): RuntimeState {
  return {
    backoff: new Map(), leases: new Map(), waiting: new Set(), inflight: new Set(), dispatches: new Map(),
    detached: new Map(), openTurns: new Set(), checkingDetached: false,
    endRunsInProgress: new Map(), finishing: new Set(), handingOff: new Set(), reviewing: new Set(),
  };
}

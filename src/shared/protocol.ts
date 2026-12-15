/** Wire types shared by the broker, the MCP shim and the tab UI. */

import { PROVIDER_IDS, type Provider } from './providers.js';

export type { Provider };
export const SUPPORTED_PROVIDERS: readonly Provider[] = PROVIDER_IDS;
export type PermissionMode = 'bypassPermissions' | 'default' | 'acceptEdits' | 'plan';
export interface WorkerConfig { model?: string | null; permissionMode?: PermissionMode | null; effort?: string | null }

export type ToolName =
  | 'list_templates'
  | 'submit_plan'
  | 'archive_run'
  | 'get_run_report'
  | 'spawn_agent'
  | 'delegate'
  | 'send_message'
  | 'read_inbox'
  | 'report_result'
  | 'get_result'
  | 'request_review'
  | 'report_review'
  | 'request_merge'
  | 'pr_status'
  | 'list_agents'
  | 'wait_for_agents'
  | 'end_agent'
  | 'handoff_agent'
  | 'read_session'
  | 'send_to_session'
  // Internal: used by the shim while a lead's tool call blocks on a gate, never exposed to models.
  | 'gate_wait'
  | 'gate_decide';

/** Who is calling a coagent tool, as observed by the MCP shim (not self-reported). */
export interface Caller {
  provider: Provider | null;
  /** Provider-native session id, as recognized by the provider's `identify` (shared/providers.ts). */
  providerSessionId: string | null;
  cwd: string | null;
}

export interface ToolRequest {
  tool: ToolName;
  args: Record<string, unknown>;
  caller: Caller;
}

export interface ToolResponse {
  ok: boolean;
  /** Text returned to the model as the tool result. */
  text: string;
  /** The call is still waiting (wait_for_agents / gate_wait): the shim polls again. */
  pending?: boolean;
  /** Short status for MCP progress notifications while pending. */
  progress?: string;
  /** A gate was opened; the shim may ask the user inline (MCP elicitation) instead of returning `text`. */
  gate?: { id: number; kind: GateKind; title: string; body: string; snapshot?: MergeSnapshot | null };
  delegation?: {
    requestId: string; status: DelegationRequestStatus; agentId?: string; gateId?: number;
    role: string; provider: Provider; providerReason: string; writable: boolean;
    branch?: string; notify: ResultDeliveryPolicy; tabUrl: string; error?: string;
  };
}

export type RunStatus = 'active' | 'ended';
export type RunKind = 'planned' | 'adhoc';
export type UpgradeStatus = 'none' | 'pending';
export type ResultDeliveryPolicy = 'each' | 'batch' | 'none';
export type DelegationRequestStatus = 'created' | 'budget_pending' | 'spawning' | 'spawned' | 'rejected' | 'failed';
export interface DelegationRequestDTO {
  requestId: string; runId: string; leadAgentId: string; args: Record<string, unknown>;
  status: DelegationRequestStatus; gateId: number | null; agentId: string | null; error: string | null;
  createdAt: string; updatedAt: string;
}
export type MergeStrategyName = 'local' | 'pull_request';
export type PlanStatus = 'none' | 'pending' | 'approved' | 'rejected' | 'expired';
export interface TemplateStepDTO { role: string; provider?: Provider; note?: string }
export interface TemplateDTO {
  name: string;
  description: string;
  source: 'repo' | 'user' | 'built-in';
  steps: TemplateStepDTO[];
}
/**
 * `interrupted`: the broker restarted while this worker had a turn open (or the user cancelled its auto-resume); the
 * lead decides whether to continue or end it. `paused`: its turn hit a provider usage/rate limit; the broker resumes it
 * in the same session at `resumeAt`. It keeps its worker slot meanwhile. A worker handed off to another provider ends
 * as `ended` (its `agent_ended` event carries `handoff`).
 */
export type AgentStatus = 'lead' | 'starting' | 'running' | 'idle' | 'reported' | 'merged' | 'error' | 'ended' | 'interrupted'
  | 'paused';
/**
 * Delivery state of a message. queued → dispatching (a turn carrying it was sent, under a lease) → delivered;
 * a 409 or an error before CloudCLI accepted the turn puts it back to queued. `cancelled`: its recipient was
 * ended or merged before it could be delivered. Messages handed over inside a tool result (read_inbox, waits) go straight
 * from queued to delivered.
 */
export type DeliveryState = 'queued' | 'dispatching' | 'delivered' | 'cancelled';
export type GateKind = 'plan' | 'merge' | 'budget' | 'session_access';
export type ExternalOutboxStatus = 'queued' | 'dispatching' | 'delivered' | 'undeliverable';
export interface ExternalOutboxDTO {
  id: number;
  targetSessionId: string;
  senderSessionId: string;
  targetProvider: Provider;
  targetProjectPath: string;
  body: string;
  status: ExternalOutboxStatus;
  attempts: number;
  leaseUntil: number | null;
  createdAt: string;
  expiresAt: string;
  deliveredAt: string | null;
  lastError: string | null;
}
/** 'failed': the user approved a merge, but git could not merge it (nothing changed; the lead may request again). */
export type GateStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'failed';

export interface MergeSnapshotFile {
  path: string;
  oldPath: string | null;
  status: string;
  additions: number | null;
  deletions: number | null;
  binary: boolean;
}

export type TrustedCommandKind = 'setup' | 'verify';

export interface VerifyResultDTO {
  command: string;
  commandHash?: string;
  exitCode: number | null;
  passed: boolean;
  durationMs: number;
  output: string;
  truncated: boolean;
  timedOut?: boolean;
  skippedReason?: string | null;
}

export interface TrustedCommandDTO {
  repoKey: string;
  kind: TrustedCommandKind;
  commandHash: string;
  command: string;
  approvedAt: string;
}

export interface PendingTrustPromptDTO {
  repoKey: string;
  repoPath: string;
  kind: TrustedCommandKind;
  commandHash: string;
  command: string;
  runId?: string;
  firstSeenAt?: string;
}

/** Immutable review material captured when a merge gate is opened. */
export interface MergeSnapshot {
  workerHead: string;
  leadHead: string;
  mergeBase: string;
  /** Named lead branch captured with the reviewed snapshot; absent on pre-v0.5 snapshots. */
  baseBranch?: string;
  files: MergeSnapshotFile[];
  diffTruncated: boolean;
  /** Review history captured when this merge gate was opened. */
  reviews?: ReviewDTO[];
  /** Present only when the lead explicitly bypassed review policy. */
  skipReviewReason?: string | null;
  /** Deterministic verification command result run before opening the gate, if configured. */
  verification?: VerifyResultDTO | null;
}

export type ReviewStatus = 'pending' | 'running' | 'passed' | 'blocked' | 'failed' | 'skipped';
export type ReviewVerdict = 'pass' | 'block';
export interface ReviewFinding {
  severity: string;
  file: string;
  line?: number | null;
  problem: string;
  fix: string;
}
export interface ReviewDTO {
  id: number;
  runId: string;
  subjectWorker: string;
  round: number;
  reviewerAgent: string | null;
  provider: Provider;
  status: ReviewStatus;
  verdict: ReviewVerdict | null;
  findings: ReviewFinding[];
  workerHead: string;
  createdAt: string;
  decidedAt: string | null;
}

/** Stored by the broker, but never included in the ordinary state/tool payloads. */
export interface MergeSnapshotData extends MergeSnapshot {
  stat: string;
  nameStatus: string;
  diff: string;
}

export interface RunDTO {
  id: string;
  leadAgentId: string;
  projectPath: string;
  status: RunStatus;
  kind?: RunKind;
  upgradeStatus?: UpgradeStatus;
  adhocIdleSince?: number | null;
  archived?: boolean;
  archivedAt?: string | null;
  parentRunId?: string | null;
  /** The current tab session is the lead of this run or another phase in its chain. */
  canManage?: boolean;
  /** endRun has started on this active run: nothing new may start in it. */
  ending?: boolean;
  planStatus: PlanStatus;
  mergeStrategy?: MergeStrategyName;
  template?: string | null;
  /** Per-provider concurrent working-worker caps. Missing means unlimited. Paused workers do not count. */
  providerCaps?: Partial<Record<Provider, number>>;
  /** Minutes a usage-limited pause waits before a cross-provider handoff; null disables it. */
  autoHandoffAfterMinutes?: number | null;
  /** Soft budget of reliably summable tokens (per-turn bills only, e.g. Codex/Antigravity). */
  budgetTokens?: number | null;
  budgetWarned?: boolean;
  /**
   * Providers whose ToS warning this run has shown. Stable run fact: unlike paged events it stays after the warning
   * scrolls out of the timeline window.
   */
  warnedProviders?: Provider[];
  createdAt: string;
  endedAt?: string | null;
  /** Totals over every turn the broker ran in this run (lead and workers). */
  usage: RunUsageDTO;
}

/**
 * How a turn ended. Rows exist only for turns CloudCLI accepted: a 409 (busy) or an error before acceptance never
 * started a turn and writes none. `aborted`: the user stopped it in CloudCLI. `interrupted`: the broker restarted while it
 * was open. null = still running.
 */
export type TurnOutcome = 'ok' | 'error' | 'aborted' | 'interrupted';

/**
 * Usage of the turns the broker ran for one agent (turns the user drives in the UI are not seen). null = unknown.
 * Token sums only include turns whose usage is a per-turn bill (Codex/Antigravity); Claude reports context snapshots, which are
 * never summed (see src/broker/usage.ts).
 */
export interface AgentUsageDTO {
  turns: number;
  /** Duration of finished turns plus the elapsed time of the running one. */
  totalMs: number | null;
  /** Elapsed time of the turn running now, null when none is. */
  currentTurnMs: number | null;
  /** Context-window occupancy at the latest snapshot, and the window it is measured against. */
  lastContextTokens: number | null;
  contextWindow: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
}

export interface RunUsageDTO {
  turns: number;
  totalMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
}

export interface AgentDTO {
  id: string;
  runId: string;
  role: string;
  provider: Provider;
  providerSessionId: string | null;
  appSessionId: string | null;
  cwd: string;
  branch: string | null;
  worktreePath: string | null;
  status: AgentStatus;
  writable?: boolean;
  resultDeliveryPolicy?: ResultDeliveryPolicy;
  replyToAgentId?: string | null;
  deliveredResult?: boolean;
  unmergedWarning?: boolean;
  task: string | null;
  model?: string | null;
  permissionMode?: PermissionMode | null;
  effort?: string | null;
  result: string | null;
  resultFiles?: string[];
  resultVerification?: string | null;
  resultOpenIssues?: string | null;
  lastError: string | null;
  /** Paused workers: when the broker resumes it (ISO), and why it paused ("usage limit" / "rate limit"). */
  resumeAt?: string | null;
  pauseReason?: string | null;
  pausedAt?: string | null;
  busy: boolean;
  /** True when the host reports a pending permission/approval prompt in this worker's native session. */
  needsInput?: boolean;
  /** Most recent things the agent did in turns the broker ran (newest last; in memory only). */
  activity: { ts: string; text: string }[];
  usage: AgentUsageDTO;
  pullRequest?: PullRequestDTO | null;
}

export interface PullRequestDTO {
  workerId: string;
  remote: string;
  url: string;
  number: number;
  headSha: string;
  base: string;
  state: string | null;
  mergeable: string | null;
  mergeStateStatus: string | null;
  checks: unknown[];
  checkedAt: string | null;
  /** Latest remotely observed head when it differs from the recorded reviewed head. */
  observedHeadSha?: string | null;
}

export interface MessageDTO {
  id: number;
  runId: string;
  from: string | null;
  to: string;
  kind: 'message' | 'result' | 'gate' | 'system';
  body: string;
  createdAt: string;
  deliveredAt: string | null;
  state: DeliveryState;
  /** How many turns were started to deliver it (a value > 1 means it was retried). */
  attempts: number;
  deliveryPolicy?: ResultDeliveryPolicy | null;
}

export interface GateDTO {
  id: number;
  runId: string;
  kind: GateKind;
  requestedBy: string;
  subjectAgent: string | null;
  payload: string;
  status: GateStatus;
  comment: string | null;
  createdAt: string;
  snapshot: MergeSnapshot | null;
  mergeStrategy?: MergeStrategyName | null;
  unreviewed?: boolean;
  leadDirty?: boolean;
  reviewProvider?: Provider | null;
  delegationRequestId?: string | null;
}

export type EventType =
  | 'run_started' | 'run_ended' | 'spawned' | 'turn_start' | 'turn_end' | 'gate_opened' | 'gate_decided' | 'merge'
  | 'wait_start' | 'wait_end' | 'recovered' | 'agent_ended'
  | 'agent_reopened'
  | 'workspace_archived' | 'workspace_deleted' | 'workspace_cleanup_failed' | 'branches_deleted'
  | 'paused' | 'resumed' | 'resume_cancelled' | 'handoff' | 'budget_warning' | 'provider_warning' | 'verify_failed' | 'turn_aborted';

/** Timeline facts that are not messages. `agentId` is the lane the event belongs to (null = the user). */
export interface EventDTO {
  id: number;
  runId: string;
  agentId: string | null;
  type: EventType;
  data: Record<string, unknown>;
  createdAt: string;
}

export interface RunDetailDTO {
  run: RunDTO;
  agents: AgentDTO[];
  messages: MessageDTO[];
  gates: GateDTO[];
  events: EventDTO[];
  reviews?: ReviewDTO[];
  /** Facts derived from complete history, so paged timeline rows cannot break controls or notifications. */
  facts?: {
    cleanup: Record<string, 'archived' | 'deleted'>;
    cleanupFailures?: Record<string, { kind: 'project' | 'session'; target: string; action: 'archive' | 'delete'; error: string }>;
    waitWindows: { agents: string[]; end: number | null; reason?: string; allFinished?: boolean }[];
  };
}

export interface HistoryCursorDTO {
  beforeEvent: number | null;
  beforeMessage: number | null;
}

/** Cheap change token for a run. Clients compare it for equality; its id components only move forwards. */
export interface StateVersionDTO {
  runId: string | null;
  revision: string | null;
  eventId: number;
  messageId: number;
  gateId: number;
  reviewId: number;
  /** Runs led by the current app session, newest first. Absent on older brokers. */
  sessionRuns?: SessionRunDTO[];
}

export type SessionRunDTO = Pick<RunDTO, 'id' | 'status' | 'archived' | 'createdAt' | 'parentRunId' | 'planStatus'> & {
  /** One-based phase within the run's parent chain. */
  phase: number;
  kind?: RunKind;
  upgradeStatus?: UpgradeStatus;
};

/** Response of GET /state for the tab. */
export interface StateDTO {
  setup: { apiKeyConfigured: boolean; registration: Record<string, string>; autoRegister: boolean;
    providersEnabled?: Record<Provider, boolean>;
    adhocIdleMinutes?: number; adhocBudgetTokens?: number | null; delegateDefaultProvider?: Provider | null;
    capabilities?: { sessionAbort?: boolean; sessionMessages?: boolean; needsInput?: boolean } };
  /** Agent id of the session the user is currently viewing, if it belongs to a run. */
  me: string | null;
  current: RunDetailDTO | null;
  runs: (RunDTO & { agentCount: number; pendingGates: number; pausedCount?: number; errorCount?: number; needsInputCount?: number })[];
  /** Untrusted repo setup/verify commands awaiting explicit user approval. */
  pendingTrust?: PendingTrustPromptDTO[];
  /** Already-trusted repo commands for the current/selected repository. */
  trustedCommands?: TrustedCommandDTO[];
  /** Every run led by this app session, newest first, including archived runs. Absent on older brokers. */
  sessionRuns?: SessionRunDTO[];
  /** Templates visible to the selected/current lead repository, in override order. */
  templates?: TemplateDTO[];
  /** A malformed or unreadable template never breaks state; the tab displays this source-scoped validation error. */
  templatesError?: string;
  /** Total run count; `runs` contains only the newest 50. */
  runsCount?: number;
  archivedRunsCount?: number;
  /** Non-null ids mean older timeline rows can be requested with the corresponding `before_*` query. */
  history?: HistoryCursorDTO | null;
  /** Present on newer brokers; older tabs safely ignore it and newer tabs fall back when it is absent. */
  revision?: string;
}

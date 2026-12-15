import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AgentDTO, AgentStatus, DeliveryState, EventDTO, EventType, GateDTO, GateKind, GateStatus, MergeSnapshot,
  AgentUsageDTO, MergeSnapshotData, MessageDTO, PlanStatus, Provider, RunDTO, RunUsageDTO, TurnOutcome,
  ReviewDTO, ReviewFinding, ReviewStatus, ReviewVerdict, MergeStrategyName, PullRequestDTO, PermissionMode,
  RunKind, UpgradeStatus, ResultDeliveryPolicy, DelegationRequestDTO, DelegationRequestStatus, TrustedCommandDTO,
  VerifyResultDTO, ExternalOutboxDTO, ExternalOutboxStatus,
} from '../shared/protocol.js';
import type { TurnUsage } from './usage.js';
import { writeLog } from './log.js';
import { isProvider } from '../shared/providers.js';

type Row = Record<string, unknown>;
/** VACUUM INTO copies on the order of 100+ MiB/s, so this stays well inside CloudCLI's 10 s startup limit. */
const MAX_BACKUP_BYTES = 512 * 2 ** 20;
export const SKIP_BACKUP_MARKER = 'skip-next-backup';
const s = (v: unknown) => (v === null || v === undefined ? null : String(v));
const n = (v: unknown) => (v === null || v === undefined ? null : Number(v));

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  lead_agent_id TEXT NOT NULL,
  project_path TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  plan_status TEXT NOT NULL DEFAULT 'none',
  created_at TEXT NOT NULL,
  ended_at TEXT
);
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id),
  role TEXT NOT NULL,
  provider TEXT NOT NULL,
  provider_session_id TEXT,
  app_session_id TEXT,
  cwd TEXT NOT NULL,
  branch TEXT,
  worktree_path TEXT,
  status TEXT NOT NULL,
  task TEXT,
  result TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agents_provider_session ON agents(provider, provider_session_id);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id),
  from_agent TEXT,
  to_agent TEXT NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL,
  delivered_at TEXT
);
CREATE TABLE IF NOT EXISTS gates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id),
  kind TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  subject_agent TEXT,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  comment TEXT,
  worker_head TEXT,
  lead_head TEXT,
  merge_base TEXT,
  diff_stat TEXT,
  name_status TEXT,
  snapshot_files TEXT,
  unified_diff TEXT,
  diff_truncated INTEGER,
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id),
  agent_id TEXT,
  type TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_run ON events(run_id, id);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
`;

/**
 * An idempotent description of the objects one version step creates. A step's `up` applies it; drift repair (see
 * VersionedMigration.repair) re-applies it to a current database whose schema was damaged by hand.
 */
export interface SchemaFragment {
  /** Table whose columns this fragment adds (and which `create` creates). */
  table?: string;
  /** CREATE TABLE/INDEX IF NOT EXISTS statement(s) run first. */
  create?: string;
  /** Columns added with ALTER TABLE ADD COLUMN when missing: name → type/constraints. */
  columns?: Record<string, string>;
  /** SQL run in the same transaction as adding that column (backfill for older rows). */
  backfill?: Record<string, string>;
  /** Indexes that must exist: name → CREATE INDEX IF NOT EXISTS statement. */
  indexes?: Record<string, string>;
  /** Indexes that must no longer exist. */
  dropIndexes?: string[];
}

/**
 * One row per turn CloudCLI accepted for an agent (see TurnOutcome). Usage columns hold the last usage event of the
 * turn; usage_kind says whether they are a context snapshot ('context') or the turn's bill ('turn').
 */
export const TURN_COLUMNS: Readonly<Record<string, string>> = {
  agent_id: 'TEXT', run_id: 'TEXT', started_at: 'TEXT', ended_at: 'TEXT', duration_ms: 'INTEGER', outcome: 'TEXT',
  usage_kind: 'TEXT', context_tokens: 'INTEGER', context_window: 'INTEGER', input_tokens: 'INTEGER',
  output_tokens: 'INTEGER', cache_read_tokens: 'INTEGER', cache_creation_tokens: 'INTEGER',
};

export const TURNS_MIGRATION: SchemaFragment = {
  table: 'turns',
  create: `CREATE TABLE IF NOT EXISTS turns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id TEXT NOT NULL,
    run_id TEXT NOT NULL REFERENCES runs(id),
    started_at TEXT NOT NULL
  )`,
  columns: TURN_COLUMNS,
  // turns_run(run_id) of older databases is dropped by v7: turns_run_agent_id(run_id, ...) covers it.
  indexes: { turns_agent: 'CREATE INDEX IF NOT EXISTS turns_agent ON turns(agent_id, id)' },
};

/** The base SCHEMA as one fragment per statement, so drift repair can name exactly what is missing. */
const BASE_FRAGMENTS: readonly SchemaFragment[] = SCHEMA.split(';').map((x) => x.trim()).filter(Boolean).map((stmt) => {
  const table = /^CREATE TABLE IF NOT EXISTS (\w+)/.exec(stmt);
  if (table) return { table: table[1], create: stmt };
  const index = /^CREATE INDEX IF NOT EXISTS (\w+)/.exec(stmt);
  if (!index) throw new Error(`unexpected base schema statement: ${stmt}`);
  return { indexes: { [index[1]]: stmt } };
});

const DELIVERY_FRAGMENT: SchemaFragment = {
  table: 'messages',
  columns: {
    gate_id: 'INTEGER',
    delivery_state: "TEXT NOT NULL DEFAULT 'queued'",
    attempts: 'INTEGER NOT NULL DEFAULT 0',
    lease_until: 'INTEGER',
  },
  backfill: {
    // Older databases only had delivered_at (set before dispatch, cleared on failure): it is the truth we have.
    delivery_state: "UPDATE messages SET delivery_state = 'delivered' WHERE delivered_at IS NOT NULL",
  },
  indexes: { messages_delivery: 'CREATE INDEX IF NOT EXISTS messages_delivery ON messages(to_agent, delivery_state)' },
  dropIndexes: ['messages_inbox'],
};

const SNAPSHOT_FRAGMENT: SchemaFragment = {
  table: 'gates',
  columns: {
    worker_head: 'TEXT', lead_head: 'TEXT', merge_base: 'TEXT', diff_stat: 'TEXT', name_status: 'TEXT',
    snapshot_files: 'TEXT', unified_diff: 'TEXT', diff_truncated: 'INTEGER',
  },
};

// Set by endRun before it waits for the repository lock: the persisted stop intent (see Broker.endRun/recover).
const ENDING_FRAGMENT: SchemaFragment = { table: 'runs', columns: { ending_at: 'TEXT' } };

// A worker paused by a provider usage/rate limit: when the broker resumes it, why, and whether the resume needs a
// "you were interrupted" message (its interrupted turn had been accepted). Persisted so a restart keeps the plan.
const PAUSE_FRAGMENT: SchemaFragment = { table: 'agents', columns: { resume_at: 'TEXT', pause_reason: 'TEXT', pause_nudge: 'INTEGER' } };

// A2: compact result stays in `result`; full text and structured handoff metadata stay out of ordinary state.
const RESULT_DETAILS_FRAGMENT: SchemaFragment = {
  table: 'agents',
  columns: { result_details: 'TEXT', result_files: 'TEXT', result_verification: 'TEXT', result_open_issues: 'TEXT' },
};

const REVIEWS_FRAGMENT: SchemaFragment = {
  table: 'reviews',
  create: `CREATE TABLE IF NOT EXISTS reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES runs(id),
    subject_worker TEXT NOT NULL REFERENCES agents(id),
    round INTEGER NOT NULL,
    reviewer_agent TEXT REFERENCES agents(id),
    provider TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    verdict TEXT,
    findings TEXT NOT NULL DEFAULT '[]',
    worker_head TEXT NOT NULL,
    created_at TEXT NOT NULL,
    decided_at TEXT
  )`,
  columns: {
    run_id: 'TEXT', subject_worker: 'TEXT', round: 'INTEGER', reviewer_agent: 'TEXT', provider: 'TEXT',
    status: "TEXT NOT NULL DEFAULT 'pending'", verdict: 'TEXT', findings: "TEXT NOT NULL DEFAULT '[]'",
    worker_head: 'TEXT', created_at: 'TEXT', decided_at: 'TEXT',
  },
  indexes: {
    reviews_subject: 'CREATE UNIQUE INDEX IF NOT EXISTS reviews_subject ON reviews(run_id, subject_worker, round)',
    reviews_reviewer: 'CREATE INDEX IF NOT EXISTS reviews_reviewer ON reviews(reviewer_agent)',
  },
};

const GATE_REVIEWS_FRAGMENT: SchemaFragment = {
  table: 'gates', columns: { review_rounds: "TEXT NOT NULL DEFAULT '[]'", skip_review_reason: 'TEXT' },
};

const OWNER_LEASE_FRAGMENT: SchemaFragment = {
  table: 'broker_lease',
  create: `CREATE TABLE IF NOT EXISTS broker_lease (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    owner TEXT NOT NULL,
    pid INTEGER NOT NULL,
    heartbeat_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  columns: { singleton: 'INTEGER', owner: 'TEXT', pid: 'INTEGER', heartbeat_at: 'INTEGER', expires_at: 'INTEGER' },
};

const OPERATIONS_FRAGMENT: SchemaFragment = {
  table: 'operations',
  create: `CREATE TABLE IF NOT EXISTS operations (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    state TEXT NOT NULL,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  columns: { id: 'TEXT', kind: 'TEXT', state: 'TEXT', payload: 'TEXT', created_at: 'TEXT', updated_at: 'TEXT' },
  indexes: { operations_state: 'CREATE INDEX IF NOT EXISTS operations_state ON operations(state, created_at)' },
};

const PULL_REQUEST_FRAGMENT: SchemaFragment = {
  table: 'runs',
  columns: { merge_strategy: "TEXT NOT NULL DEFAULT 'local'" },
  create: `CREATE TABLE IF NOT EXISTS pull_requests (
    worker_id TEXT PRIMARY KEY REFERENCES agents(id), remote TEXT NOT NULL, url TEXT NOT NULL, number INTEGER NOT NULL,
    head_sha TEXT NOT NULL, base TEXT NOT NULL, state TEXT, mergeable TEXT, merge_state_status TEXT,
    checks TEXT NOT NULL DEFAULT '[]', checked_at TEXT
  )`,
};
const GATE_STRATEGY_FRAGMENT: SchemaFragment = { table: 'gates', columns: { merge_strategy: 'TEXT' } };
const RUN_TEMPLATE_FRAGMENT: SchemaFragment = { table: 'runs', columns: { template: 'TEXT' } };

const QUOTA_BUDGET_FRAGMENT: SchemaFragment = {
  table: 'runs',
  columns: {
    provider_caps: "TEXT NOT NULL DEFAULT '{}'",
    auto_handoff_after_minutes: 'REAL',
    budget_tokens: 'INTEGER',
    budget_warned: 'INTEGER NOT NULL DEFAULT 0',
    budget_spawn_overrides: 'INTEGER NOT NULL DEFAULT 0',
  },
};
const PAUSED_AT_FRAGMENT: SchemaFragment = { table: 'agents', columns: { paused_at: 'TEXT' } };
const RUN_ARCHIVE_FRAGMENT: SchemaFragment = {
  table: 'runs',
  columns: {
    archived: 'INTEGER NOT NULL DEFAULT 0', archived_at: 'TEXT', report: 'TEXT', parent_run_id: 'TEXT REFERENCES runs(id)',
  },
  indexes: { runs_parent: 'CREATE INDEX IF NOT EXISTS runs_parent ON runs(parent_run_id)' },
};
const AGENT_CONFIG_FRAGMENT: SchemaFragment = {
  table: 'agents', columns: { model: 'TEXT', permission_mode: 'TEXT', effort: 'TEXT' },
};

const FLEXIBLE_DELEGATION_FRAGMENT: SchemaFragment = {
  table: 'runs',
  columns: {
    kind: "TEXT NOT NULL DEFAULT 'planned'", upgrade_status: "TEXT NOT NULL DEFAULT 'none'", adhoc_idle_since: 'INTEGER',
  },
};
const FLEXIBLE_AGENT_FRAGMENT: SchemaFragment = {
  table: 'agents',
  columns: {
    writable: 'INTEGER NOT NULL DEFAULT 0', result_delivery_policy: "TEXT NOT NULL DEFAULT 'batch'", reply_to_agent_id: 'TEXT',
  },
  backfill: {
    writable: "UPDATE agents SET writable=CASE WHEN role='lead' OR role IN ('helper','planner','reviewer') THEN 0 ELSE 1 END",
  },
  indexes: { agents_reply_to: 'CREATE INDEX IF NOT EXISTS agents_reply_to ON agents(reply_to_agent_id)' },
};
const FLEXIBLE_MESSAGE_FRAGMENT: SchemaFragment = { table: 'messages', columns: { delivery_policy: 'TEXT' } };
const FLEXIBLE_GATE_FRAGMENT: SchemaFragment = { table: 'gates', columns: {
  unreviewed: 'INTEGER', lead_dirty: 'INTEGER', review_provider: 'TEXT', delegation_request_id: 'TEXT',
} };
const DELEGATION_REQUESTS_FRAGMENT: SchemaFragment = {
  table: 'delegation_requests',
  create: `CREATE TABLE IF NOT EXISTS delegation_requests (
    request_id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), lead_agent_id TEXT NOT NULL,
    args_json TEXT NOT NULL, status TEXT NOT NULL, gate_id INTEGER, agent_id TEXT, error TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  )`,
  columns: { request_id: 'TEXT', run_id: 'TEXT', lead_agent_id: 'TEXT', args_json: 'TEXT', status: 'TEXT',
    gate_id: 'INTEGER', agent_id: 'TEXT', error: 'TEXT', created_at: 'TEXT', updated_at: 'TEXT' },
  indexes: {
    delegation_requests_run: 'CREATE INDEX IF NOT EXISTS delegation_requests_run ON delegation_requests(run_id, created_at)',
    delegation_requests_gate: 'CREATE INDEX IF NOT EXISTS delegation_requests_gate ON delegation_requests(gate_id)',
  },
};

const PR_OBSERVED_HEAD_FRAGMENT: SchemaFragment = {
  table: 'pull_requests',
  columns: { observed_head_sha: 'TEXT' },
};
const TRUSTED_COMMANDS_FRAGMENT: SchemaFragment = {
  table: 'trusted_commands',
  create: `CREATE TABLE IF NOT EXISTS trusted_commands (
    repo_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    command_hash TEXT NOT NULL,
    command TEXT NOT NULL,
    approved_at TEXT NOT NULL,
    PRIMARY KEY (repo_key, kind, command_hash)
  )`,
  columns: { repo_key: 'TEXT', kind: 'TEXT', command_hash: 'TEXT', command: 'TEXT', approved_at: 'TEXT' },
};
const EXTERNAL_OUTBOX_FRAGMENT: SchemaFragment = {
  table: 'external_outbox',
  create: `CREATE TABLE IF NOT EXISTS external_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    target_session_id TEXT NOT NULL,
    sender_session_id TEXT NOT NULL,
    target_provider TEXT NOT NULL,
    target_project_path TEXT NOT NULL,
    body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    attempts INTEGER NOT NULL DEFAULT 0,
    lease_until INTEGER,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    delivered_at TEXT,
    last_error TEXT
  )`,
  columns: {
    id: 'INTEGER', target_session_id: 'TEXT', sender_session_id: 'TEXT', target_provider: 'TEXT', target_project_path: 'TEXT',
    body: 'TEXT', status: 'TEXT', attempts: 'INTEGER', lease_until: 'INTEGER', created_at: 'TEXT', expires_at: 'TEXT',
    delivered_at: 'TEXT', last_error: 'TEXT',
  },
  indexes: {
    external_outbox_target: 'CREATE INDEX IF NOT EXISTS external_outbox_target ON external_outbox(target_session_id, status)',
    external_outbox_expires: 'CREATE INDEX IF NOT EXISTS external_outbox_expires ON external_outbox(status, expires_at)',
  },
};

/** Indexes for the hot queries in this file; test/migrations.test.ts checks each one against the real statement. */
const HOT_INDEXES_FRAGMENT: SchemaFragment = {
  indexes: {
    agents_run_created: 'CREATE INDEX IF NOT EXISTS agents_run_created ON agents(run_id, created_at)',
    agents_app_session: 'CREATE INDEX IF NOT EXISTS agents_app_session ON agents(app_session_id)',
    messages_run_id: 'CREATE INDEX IF NOT EXISTS messages_run_id ON messages(run_id, id)',
    messages_delivery_id: 'CREATE INDEX IF NOT EXISTS messages_delivery_id ON messages(delivery_state, id)',
    messages_gate_id: 'CREATE INDEX IF NOT EXISTS messages_gate_id ON messages(gate_id, id)',
    gates_run_id: 'CREATE INDEX IF NOT EXISTS gates_run_id ON gates(run_id, id)',
    gates_pending_subject: 'CREATE INDEX IF NOT EXISTS gates_pending_subject ON gates(run_id, kind, status, subject_agent)',
    turns_run_agent_id: 'CREATE INDEX IF NOT EXISTS turns_run_agent_id ON turns(run_id, agent_id, id)',
  },
  // turns_run is redundant with turns_run_agent_id; messages_delivery_lease_id was this index set's pre-release shape.
  dropIndexes: ['turns_run', 'messages_delivery_lease_id'],
};

type Tx = (fn: () => void) => void;
const inline: Tx = (fn) => fn();

/** Applies a fragment idempotently. `tx` wraps each column's ALTER + backfill (a no-op inside a step's transaction). */
function applyFragment(db: DatabaseSync, f: SchemaFragment, tx: Tx = inline) {
  if (f.create) db.exec(f.create);
  if (f.table && f.columns) {
    const cols = new Set((db.prepare(`PRAGMA table_info(${f.table})`).all() as Row[]).map((r) => String(r.name)));
    for (const [name, type] of Object.entries(f.columns)) {
      if (cols.has(name)) continue;
      tx(() => {
        db.exec(`ALTER TABLE ${f.table} ADD COLUMN ${name} ${type}`);
        const backfill = f.backfill?.[name];
        if (backfill) db.exec(backfill);
      });
    }
  }
  for (const i of f.dropIndexes ?? []) db.exec(`DROP INDEX IF EXISTS ${i}`);
  for (const sql of Object.values(f.indexes ?? {})) db.exec(sql);
}

/** What applyFragment would change, in the same order (read-only). */
function fragmentPending(db: DatabaseSync, f: SchemaFragment, tables: Set<string>, indexes: Set<string>): string[] {
  const out: string[] = [];
  if (f.table && !tables.has(f.table)) {
    out.push(`table ${f.table}`);
    return out;
  }
  if (f.table && f.columns) {
    const cols = new Set((db.prepare(`PRAGMA table_info(${f.table})`).all() as Row[]).map((r) => String(r.name)));
    for (const c of Object.keys(f.columns)) if (!cols.has(c)) out.push(`column ${f.table}.${c}`);
  }
  for (const i of f.dropIndexes ?? []) if (indexes.has(i)) out.push(`drop index ${i}`);
  for (const i of Object.keys(f.indexes ?? {})) if (!indexes.has(i)) out.push(`index ${i}`);
  return out;
}

export interface VersionedMigration {
  /** Monotonically increasing, gap-free; append only. Never edit a released step's `up`. */
  version: number;
  description: string;
  /** Primary table, when the step has one (introspection only). */
  table?: string;
  /** Runs in one transaction with the PRAGMA user_version update: all of it commits, or none of it. */
  up(db: DatabaseSync): void;
  /**
   * Optional drift repair: idempotent fragments re-applied on every open to a database at or past this version (for
   * a hand-damaged schema; never backed up, never changes user_version). Unlike `up`, this may be edited later: when
   * a newer step drops or renames something, remove it here too, or repair would bring it back.
   */
  repair?: readonly SchemaFragment[];
}

const fragmentStep = (version: number, description: string, fragments: readonly SchemaFragment[], table?: string): VersionedMigration => ({
  version, description, table, repair: fragments,
  up: (db) => { for (const f of fragments) applyFragment(db, f); },
});

function installLeaseGuards(db: DatabaseSync, owner: string) {
  const expected = owner.replaceAll("'", "''");
  const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type='table'
    AND name NOT LIKE 'sqlite_%' AND name != 'broker_lease'`).all() as Row[]).map((row) => String(row.name));
  for (const table of tables) {
    for (const action of ['INSERT', 'UPDATE', 'DELETE']) {
      const trigger = `lease_${table}_${action.toLowerCase()}`;
      db.exec(`DROP TRIGGER IF EXISTS temp.${trigger}`);
      db.exec(`CREATE TEMP TRIGGER ${trigger} BEFORE ${action} ON main.${table}
        WHEN NOT EXISTS (SELECT 1 FROM broker_lease WHERE singleton=1 AND owner='${expected}')
        BEGIN SELECT RAISE(ABORT, 'broker database lease lost'); END`);
    }
  }
}

/**
 * The schema ledger. PRAGMA user_version records the last step applied; Store applies every newer step in order, each
 * in its own transaction together with the user_version bump, and backs the database up first whenever a step is
 * pending. A database whose user_version is newer than the last step here refuses to open (downgrade).
 *
 * Databases from before the ledger (user_version 0) are matched to v1–v6 by inferredLegacyVersion().
 *
 * To change the schema, APPEND a step; never reorder, renumber or edit a released `up`:
 *
 *   { version: N, description: 'short summary', up: (db) => { db.exec('ALTER TABLE ...'); } }
 *
 * - `up` may run any SQL: renames, table rebuilds, constraint changes, multi-statement backfills. It must not COMMIT.
 *   For a purely additive change, `fragmentStep(N, description, [fragment])` also gives it drift repair.
 *   `fragmentStep` shares each fragment object between `up` and `repair`, so never edit a released step's fragment in place.
 * - Also update Store.diagnostics() (its `expected` column map) for new tables/columns; pendingMigrations() and the
 *   repair list follow from `repair` automatically.
 * - Add the shape to test/migrations.test.ts (upgrade from N-1, idempotent, backup only on the version change).
 * - v8 = result details (A2), v9 = reviews (A3), v10 = PR merge strategy (C10), v11 = lease/operations (B9),
 *   v12 = selected plan template (C12), v13 = provider quotas and token budgets (C12), v14 = archive and phase chains,
 *   v15 = per-worker provider configuration.
 *   Parallel branches must renumber
 *   their appended step when rebasing if another migration lands first.
 */
export const MIGRATIONS: readonly VersionedMigration[] = [
  { version: 1, description: 'initial run, agent, message, gate and event schema', repair: BASE_FRAGMENTS,
    up: (db) => db.exec(SCHEMA) },
  fragmentStep(2, 'reliable message delivery leases', [DELIVERY_FRAGMENT], 'messages'),
  fragmentStep(3, 'merge gate snapshots', [SNAPSHOT_FRAGMENT], 'gates'),
  fragmentStep(4, 'turn accounting', [TURNS_MIGRATION], 'turns'),
  fragmentStep(5, 'persisted run ending intent', [ENDING_FRAGMENT], 'runs'),
  fragmentStep(6, 'paused worker resume state', [PAUSE_FRAGMENT], 'agents'),
  fragmentStep(7, 'hot-path query indexes', [HOT_INDEXES_FRAGMENT]),
  fragmentStep(8, 'structured agent result details', [RESULT_DETAILS_FRAGMENT], 'agents'),
  fragmentStep(9, 'structured worker review rounds', [REVIEWS_FRAGMENT, GATE_REVIEWS_FRAGMENT], 'reviews'),
  fragmentStep(10, 'pull request merge strategy', [PULL_REQUEST_FRAGMENT, GATE_STRATEGY_FRAGMENT], 'pull_requests'),
  { version: 11, description: 'broker ownership lease and persisted operations', table: 'broker_lease',
    repair: [OWNER_LEASE_FRAGMENT, OPERATIONS_FRAGMENT], up: (db) => {
      applyFragment(db, OWNER_LEASE_FRAGMENT); applyFragment(db, OPERATIONS_FRAGMENT);
    } },
  fragmentStep(12, 'plan template selected for a run', [RUN_TEMPLATE_FRAGMENT], 'runs'),
  fragmentStep(13, 'provider quotas and run token budgets', [QUOTA_BUDGET_FRAGMENT, PAUSED_AT_FRAGMENT], 'runs'),
  fragmentStep(14, 'run archive reports and phase chains', [RUN_ARCHIVE_FRAGMENT], 'runs'),
  fragmentStep(15, 'per-worker provider configuration', [AGENT_CONFIG_FRAGMENT], 'agents'),
  fragmentStep(16, 'flexible delegation runs, agents, messages and requests', [FLEXIBLE_DELEGATION_FRAGMENT,
    FLEXIBLE_AGENT_FRAGMENT, FLEXIBLE_MESSAGE_FRAGMENT, FLEXIBLE_GATE_FRAGMENT, DELEGATION_REQUESTS_FRAGMENT], 'delegation_requests'),
  { version: 17, description: 'pull request observed head column and trusted repo commands', table: 'trusted_commands',
    repair: [PR_OBSERVED_HEAD_FRAGMENT, TRUSTED_COMMANDS_FRAGMENT],
    up: (db) => {
      applyFragment(db, PR_OBSERVED_HEAD_FRAGMENT);
      applyFragment(db, TRUSTED_COMMANDS_FRAGMENT);
      // Backfill observed_head_sha from legacy checks JSON markers and strip the synthetic marker entry.
      const rows = db.prepare('SELECT worker_id, checks, observed_head_sha FROM pull_requests').all() as Row[];
      const update = db.prepare('UPDATE pull_requests SET observed_head_sha = ?, checks = ? WHERE worker_id = ?');
      for (const row of rows) {
        let parsed: unknown[];
        try { parsed = JSON.parse(String(row.checks ?? '[]')) as unknown[]; } catch { continue; }
        if (!Array.isArray(parsed)) continue;
        const marker = parsed.find((c) => c && typeof c === 'object'
          && typeof (c as Record<string, unknown>).__coagentObservedHeadSha === 'string') as Record<string, unknown> | undefined;
        if (!marker) continue;
        const cleaned = parsed.filter((c) => c !== marker);
        const observed = s(row.observed_head_sha) ?? String(marker.__coagentObservedHeadSha);
        update.run(observed, JSON.stringify(cleaned), String(row.worker_id));
      }
    } },
  fragmentStep(18, 'external session outbox', [EXTERNAL_OUTBOX_FRAGMENT], 'external_outbox'),
  { version: 19, description: 'expire pending plan and upgrade states on ended runs',
    up: (db) => {
      db.exec(`UPDATE runs
        SET plan_status = CASE WHEN plan_status = 'pending' THEN CASE WHEN kind = 'adhoc' THEN 'none' ELSE 'expired' END ELSE plan_status END,
            upgrade_status = CASE WHEN upgrade_status = 'pending' THEN 'none' ELSE upgrade_status END
        WHERE status = 'ended' AND (plan_status = 'pending' OR upgrade_status = 'pending')`);
    } },
];

export const SCHEMA_VERSION = MIGRATIONS.at(-1)?.version ?? 0;

/**
 * The authoritative startup election, deliberately run before Store can back up or migrate. Creating the v11 lease
 * table early is idempotent; BEGIN IMMEDIATE makes stale takeover and owner exclusion atomic across all starters.
 */
export function acquireLeaseBeforeMigration(file: string, owner: string, pid: number, ttlMs: number,
  pidAlive: (pid: number) => boolean, now = Date.now()): { acquired: boolean; owner: string; pid: number; expiresAt: number } {
  const db = new DatabaseSync(file, { timeout: 5_000 });
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec(OWNER_LEASE_FRAGMENT.create!);
    const row = db.prepare('SELECT owner, pid, expires_at FROM broker_lease WHERE singleton=1').get() as Row | undefined;
    if (row && String(row.owner) !== owner && Number(row.expires_at) > now && pidAlive(Number(row.pid))) {
      db.exec('ROLLBACK');
      return { acquired: false, owner: String(row.owner), pid: Number(row.pid), expiresAt: Number(row.expires_at) };
    }
    const expiresAt = now + ttlMs;
    db.prepare(`INSERT INTO broker_lease(singleton,owner,pid,heartbeat_at,expires_at) VALUES(1,?,?,?,?)
      ON CONFLICT(singleton) DO UPDATE SET owner=excluded.owner,pid=excluded.pid,
      heartbeat_at=excluded.heartbeat_at,expires_at=excluded.expires_at`).run(owner, pid, now, expiresAt);
    db.exec('COMMIT');
    return { acquired: true, owner, pid, expiresAt };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction never began */ }
    throw error;
  } finally { db.close(); }
}

const hasColumn = (db: DatabaseSync, table: string, column: string) =>
  (db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).some((r) => String(r.name) === column);
const hasTable = (db: DatabaseSync, table: string) => !!db.prepare(
  "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
).get(table);

/** Infer the newest contiguous historical shape for databases created before the ledger existed. Frozen at v6. */
function inferredLegacyVersion(db: DatabaseSync): number {
  if (!['runs', 'agents', 'messages', 'gates', 'events', 'kv'].every((table) => hasTable(db, table))) return 0;
  let version = 1;
  if (!hasColumn(db, 'messages', 'delivery_state')) return version;
  version = 2;
  if (!hasColumn(db, 'gates', 'worker_head')) return version;
  version = 3;
  if (!hasTable(db, 'turns')) return version;
  version = 4;
  if (!hasColumn(db, 'runs', 'ending_at')) return version;
  version = 5;
  if (!hasColumn(db, 'agents', 'resume_at')) return version;
  return 6;
}

const recordedVersion = (db: DatabaseSync) => Number((db.prepare('PRAGMA user_version').get() as Row).user_version ?? 0);

export function schemaVersion(db: DatabaseSync): number {
  return recordedVersion(db) || inferredLegacyVersion(db);
}

/** Refuses a database written by a newer coagent: its schema may not mean what this code expects. */
function assertSupported(db: DatabaseSync, latest: number) {
  const recorded = recordedVersion(db);
  if (recorded > latest) {
    throw new Error(`database is from a newer coagent (v${recorded}, this plugin supports v${latest}); upgrade the plugin`);
  }
}

/** Drift repair a database at `version` gets: the repair fragments of every step it already has, in order. */
function repairFragments(version: number, migrations: readonly VersionedMigration[]): SchemaFragment[] {
  return migrations.filter((m) => m.version <= version).flatMap((m) => m.repair ?? []);
}

function names(db: DatabaseSync, type: 'table' | 'index') {
  return new Set((db.prepare('SELECT name FROM sqlite_master WHERE type = ?').all(type) as Row[]).map((r) => String(r.name)));
}

/** Read-only description of the version steps and the drift repair Store would apply. Throws for a newer database. */
export function pendingMigrations(db: DatabaseSync): string[] {
  assertSupported(db, SCHEMA_VERSION);
  const version = schemaVersion(db);
  const steps = MIGRATIONS.filter((m) => m.version > version);
  if (steps.length) return steps.map((m) => `v${m.version}: ${m.description}`);
  const tables = names(db, 'table');
  const indexes = names(db, 'index');
  return repairFragments(version, MIGRATIONS).flatMap((f) => fragmentPending(db, f, tables, indexes));
}

export interface NewAgent {
  id: string;
  runId: string;
  role: string;
  provider: Provider;
  providerSessionId?: string | null;
  appSessionId?: string | null;
  cwd: string;
  branch?: string | null;
  worktreePath?: string | null;
  status: AgentStatus;
  task?: string | null;
  model?: string | null;
  permissionMode?: PermissionMode | null;
  effort?: string | null;
  writable?: boolean;
  resultDeliveryPolicy?: ResultDeliveryPolicy;
  replyToAgentId?: string | null;
}

/** Single source of truth for coagent state. Synchronous (node:sqlite), safe because the broker is one process. */
export class Store {
  private db: DatabaseSync;
  /** In-flight dispatches are process-local and intentionally not persisted. */
  readonly busy = new Set<string>();
  readonly busySince = new Map<string, number>();
  /** Recent activity per agent, captured from the run streams (process-local, like `busy`). */
  readonly activity = new Map<string, { ts: string; text: string; key?: string }[]>();

  private readonly migrations: readonly VersionedMigration[];
  /** undefined = this Store never joined lease coordination; string = owner; null = lost/released (fail closed). */
  private leaseOwner: string | null | undefined = undefined;

  /** `opts.migrations` replaces the ledger (tests only). */
  constructor(file: string, private now: () => Date = () => new Date(),
    opts: { maxBackupBytes?: number; migrations?: readonly VersionedMigration[] } = {}) {
    this.migrations = opts.migrations ?? MIGRATIONS;
    this.db = new DatabaseSync(file, { timeout: 5_000 });
    try {
      assertSupported(this.db, this.latestVersion);
      if (this.needsMigration()) this.backupOrSkip(file, opts.maxBackupBytes ?? MAX_BACKUP_BYTES);
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
      this.migrate();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /** Whether opening this existing coagent database will apply any schema change (same list migrate() applies). */
  private needsMigration() {
    const userTables = this.db.prepare(`SELECT count(*) AS n FROM sqlite_master
      WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'broker_lease'`).get() as Row;
    if (Number(userTables.n) === 0) return false; // A new/empty database has no user state to preserve.
    return schemaVersion(this.db) < this.latestVersion;
  }

  private get latestVersion() { return this.migrations.at(-1)?.version ?? 0; }

  /**
   * The backup runs before the broker prints its readiness line, and CloudCLI kills a plugin that is not ready within
   * 10 s, so a database too large to copy in time refuses to start with instructions instead of being killed mid-copy.
   * Escape hatch: a `skip-next-backup` file next to the database (consumed on use) or COAGENT_SKIP_BACKUP=1.
   */
  private backupOrSkip(file: string, maxBytes: number) {
    const marker = path.join(path.dirname(file), SKIP_BACKUP_MARKER);
    if (fs.existsSync(marker) || process.env.COAGENT_SKIP_BACKUP === '1') {
      writeLog('warn', 'skipping database migration backup by explicit override', { db: file });
      fs.rmSync(marker, { force: true });
      return;
    }
    const bytes = [file, `${file}-wal`].reduce((sum, f) => sum + (fs.statSync(f, { throwIfNoEntry: false })?.size ?? 0), 0);
    if (bytes > maxBytes) {
      throw new Error(`database ${file} is ${Math.round(bytes / 2 ** 20)} MiB, too large to back up within CloudCLI's `
        + `startup limit; copy it somewhere safe, then create ${marker} and restart to migrate without a backup`);
    }
    this.backupBeforeMigration(file);
  }

  /** VACUUM INTO includes committed WAL contents in one consistent, standalone SQLite file. */
  private backupBeforeMigration(file: string) {
    const dir = path.join(path.dirname(file), 'backups');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stamp = this.now().toISOString().replace(/[-:.]/g, '');
    let backup = path.join(dir, `coagent-${stamp}.db`);
    for (let suffix = 1; fs.existsSync(backup); suffix++) backup = path.join(dir, `coagent-${stamp}-${suffix}.db`);
    const started = Date.now();
    try {
      this.db.prepare('VACUUM INTO ?').run(backup);
      fs.chmodSync(backup, 0o600);

      const backups = fs.readdirSync(dir).filter((name) => /^coagent-.*\.db$/.test(name)).map((name) => {
        const filename = path.join(dir, name);
        return { filename, name, mtime: fs.statSync(filename).mtimeMs };
      }).sort((a, b) => b.mtime - a.mtime || b.name.localeCompare(a.name));
      for (const old of backups.slice(5)) fs.rmSync(old.filename);
      writeLog('info', 'database migration backup complete', {
        backup, durationMs: Date.now() - started, bytes: fs.statSync(backup).size,
      });
    } catch (error) {
      try { fs.rmSync(backup, { force: true }); } catch { /* preserve the original failure */ }
      throw new Error(`database migration backup failed before schema changes: ${(error as Error).message}`, { cause: error });
    }
  }

  /** Idempotent: each version step and its ledger update commit atomically; then drift repair for steps <= version. */
  private migrate() {
    let version = schemaVersion(this.db);
    for (const m of this.migrations) {
      if (m.version <= version) continue;
      this.transaction(() => {
        m.up(this.db);
        this.db.exec(`PRAGMA user_version = ${m.version}`);
      });
      version = m.version;
    }
    for (const f of repairFragments(version, this.migrations)) applyFragment(this.db, f, (fn) => this.transaction(fn));
  }

  close() { this.db.close(); }

  diagnostics(now = Date.now()) {
    const expected: Record<string, string[]> = {
      runs: ['id', 'lead_agent_id', 'project_path', 'status', 'plan_status', 'created_at', 'ended_at', 'ending_at', 'merge_strategy',
        'template', 'provider_caps', 'auto_handoff_after_minutes', 'budget_tokens', 'budget_warned', 'budget_spawn_overrides',
        'archived', 'archived_at', 'report', 'parent_run_id', 'kind', 'upgrade_status', 'adhoc_idle_since'],
      agents: ['id', 'run_id', 'role', 'provider', 'status', 'created_at', 'resume_at', 'pause_reason', 'pause_nudge',
        'result_details', 'result_files', 'result_verification', 'result_open_issues', 'paused_at', 'model', 'permission_mode', 'effort',
        'writable', 'result_delivery_policy', 'reply_to_agent_id'],
      messages: ['id', 'run_id', 'to_agent', 'kind', 'body', 'created_at', 'delivered_at', 'gate_id',
        'delivery_state', 'attempts', 'lease_until', 'delivery_policy'],
      gates: ['id', 'run_id', 'kind', 'status', 'created_at', 'worker_head', 'lead_head', 'merge_base',
        'diff_stat', 'name_status', 'snapshot_files', 'unified_diff', 'diff_truncated', 'review_rounds', 'skip_review_reason', 'merge_strategy',
        'unreviewed', 'lead_dirty', 'review_provider', 'delegation_request_id'],
      events: ['id', 'run_id', 'type', 'data', 'created_at'],
      turns: ['id', ...Object.keys(TURN_COLUMNS)],
      reviews: ['id', 'run_id', 'subject_worker', 'round', 'reviewer_agent', 'provider', 'status', 'verdict',
        'findings', 'worker_head', 'created_at', 'decided_at'],
      broker_lease: ['singleton', 'owner', 'pid', 'heartbeat_at', 'expires_at'],
      operations: ['id', 'kind', 'state', 'payload', 'created_at', 'updated_at'],
      pull_requests: ['worker_id', 'remote', 'url', 'number', 'head_sha', 'base', 'state', 'mergeable', 'merge_state_status', 'checks', 'checked_at', 'observed_head_sha'],
      delegation_requests: ['request_id', 'run_id', 'lead_agent_id', 'args_json', 'status', 'gate_id', 'agent_id', 'error', 'created_at', 'updated_at'],
      trusted_commands: ['repo_key', 'kind', 'command_hash', 'command', 'approved_at'],
      external_outbox: ['id', 'target_session_id', 'sender_session_id', 'target_provider', 'target_project_path', 'body', 'status', 'attempts', 'lease_until', 'created_at', 'expires_at', 'delivered_at', 'last_error'],
      kv: ['k', 'v'],
    };
    const missingColumns: Record<string, string[]> = {};
    const actualColumns: Record<string, string[]> = {};
    for (const [table, columns] of Object.entries(expected)) {
      const names = (this.db.prepare(`PRAGMA table_info(${table})`).all() as Row[]).map((r) => String(r.name));
      actualColumns[table] = names;
      const actual = new Set(names);
      const missing = columns.filter((c) => !actual.has(c));
      if (missing.length) missingColumns[table] = missing;
    }
    const countBy = (table: 'runs' | 'agents') => Object.fromEntries(
      (this.db.prepare(`SELECT status, COUNT(*) AS count FROM ${table} GROUP BY status`).all() as Row[])
        .map((r) => [String(r.status), Number(r.count)]),
    );
    const undelivered = this.db.prepare('SELECT COUNT(*) AS count FROM messages WHERE delivered_at IS NULL').get() as Row;
    const undeliveredByAgent = Object.fromEntries((this.db.prepare(
      'SELECT to_agent, COUNT(*) AS count FROM messages WHERE delivered_at IS NULL GROUP BY to_agent',
    ).all() as Row[]).map((r) => [String(r.to_agent), Number(r.count)]));
    return {
      schema: { version: schemaVersion(this.db), latestVersion: this.latestVersion,
        ok: Object.keys(missingColumns).length === 0, columns: actualColumns, missingColumns },
      counts: { runs: countBy('runs'), agents: countBy('agents') },
      stuckBusy: [...this.busySince.entries()].filter(([, since]) => now - since > 30 * 60_000)
        .map(([agentId, since]) => ({ agentId, since: new Date(since).toISOString() })),
      undelivered: { total: Number(undelivered.count), byAgent: undeliveredByAgent },
      endingRuns: this.endingRuns(), lease: this.leaseStatus(), operations: this.pendingOperations(),
    };
  }
  private ts() { return this.now().toISOString(); }

  private txDepth = 0;
  private assertLease() {
    if (this.leaseOwner === undefined) return;
    if (this.leaseOwner === null) throw new Error('broker database lease lost; refusing to mutate shared state');
    const row = this.db.prepare('SELECT owner FROM broker_lease WHERE singleton = 1').get() as Row | undefined;
    if (row?.owner !== this.leaseOwner) throw new Error('broker database lease lost; refusing to mutate shared state');
  }
  /** Fencing check before a non-SQL side effect (git/CloudCLI). No-op for unleased unit-test stores. */
  assertOwner() { this.assertLease(); }
  /** Runs `fn` atomically. Nested calls join the outer transaction. */
  transaction<T>(fn: () => T): T {
    if (this.txDepth) { this.txDepth++; try { return fn(); } finally { this.txDepth--; } }
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth = 1;
    try { this.assertLease(); const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; } finally { this.txDepth = 0; }
  }

  /** Atomically takes an absent/stale lease. A live pid plus an unexpired heartbeat excludes this process. */
  acquireLease(owner: string, pid: number, ttlMs: number, pidAlive: (pid: number) => boolean): { acquired: boolean; owner: string; pid: number; expiresAt: number } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const now = this.now().getTime();
      const row = this.db.prepare('SELECT owner, pid, expires_at FROM broker_lease WHERE singleton = 1').get() as Row | undefined;
      const live = row && Number(row.expires_at) > now && pidAlive(Number(row.pid));
      if (live && String(row.owner) !== owner) {
        this.db.exec('ROLLBACK');
        return { acquired: false, owner: String(row.owner), pid: Number(row.pid), expiresAt: Number(row.expires_at) };
      }
      const expiresAt = now + ttlMs;
      this.db.prepare(`INSERT INTO broker_lease(singleton, owner, pid, heartbeat_at, expires_at) VALUES(1,?,?,?,?)
        ON CONFLICT(singleton) DO UPDATE SET owner=excluded.owner,pid=excluded.pid,
        heartbeat_at=excluded.heartbeat_at,expires_at=excluded.expires_at`).run(owner, pid, now, expiresAt);
      this.db.exec('COMMIT');
      this.leaseOwner = owner;
      installLeaseGuards(this.db, owner);
      return { acquired: true, owner, pid, expiresAt };
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  renewLease(ttlMs: number): boolean {
    if (typeof this.leaseOwner !== 'string') return false;
    const now = this.now().getTime();
    const changed = Number(this.db.prepare(`UPDATE broker_lease SET heartbeat_at=?, expires_at=?
      WHERE singleton=1 AND owner=?`).run(now, now + ttlMs, this.leaseOwner).changes) > 0;
    if (!changed) this.leaseOwner = null;
    return changed;
  }
  releaseLease() {
    if (typeof this.leaseOwner !== 'string') return;
    this.db.prepare('DELETE FROM broker_lease WHERE singleton=1 AND owner=?').run(this.leaseOwner);
    this.leaseOwner = null;
  }
  leaseStatus() {
    const row = this.db.prepare('SELECT owner,pid,heartbeat_at,expires_at FROM broker_lease WHERE singleton=1').get() as Row | undefined;
    return row ? { owner: String(row.owner), pid: Number(row.pid), heartbeatAt: Number(row.heartbeat_at), expiresAt: Number(row.expires_at), owned: row.owner === this.leaseOwner } : null;
  }
  addOperation(id: string, kind: string, payload: Record<string, unknown>) {
    this.transaction(() => this.db.prepare(`INSERT INTO operations(id,kind,state,payload,created_at,updated_at)
      VALUES(?,?,'pending',?,?,?)`).run(id, kind, JSON.stringify(payload), this.ts(), this.ts()));
  }
  pendingOperations(): { id: string; kind: string; state: string; payload: Record<string, unknown> }[] {
    return (this.db.prepare("SELECT id,kind,state,payload FROM operations WHERE state IN ('pending','created') ORDER BY created_at").all() as Row[])
      .map((r) => ({ id: String(r.id), kind: String(r.kind), state: String(r.state),
        payload: JSON.parse(String(r.payload)) as Record<string, unknown> }));
  }
  setOperationState(id: string, state: 'created') { this.transaction(() => {
    this.db.prepare('UPDATE operations SET state=?, updated_at=? WHERE id=?').run(state, this.ts(), id);
  }); }
  completeOperation(id: string) { this.transaction(() => { this.db.prepare('DELETE FROM operations WHERE id=?').run(id); }); }

  // ── runs ──────────────────────────────────────────────────────────
  createRun(id: string, leadAgentId: string, projectPath: string, mergeStrategy: MergeStrategyName = 'local', parentRunId: string | null = null,
    kind: RunKind = 'planned') {
    this.db.prepare('INSERT INTO runs (id, lead_agent_id, project_path, merge_strategy, parent_run_id, kind, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(id, leadAgentId, projectPath, mergeStrategy, parentRunId, kind, this.ts());
  }
  run(id: string): RunDTO | null {
    const r = this.db.prepare(`SELECT r.*, ${WARNED_PROVIDERS_SQL} FROM runs r WHERE r.id = ?`).get(id) as Row | undefined;
    return r ? this.toRun(r) : null;
  }
  runs(limit?: number, includeArchived = true): RunDTO[] {
    const usage = this.runUsages();
    const sql = `SELECT r.*, ${WARNED_PROVIDERS_SQL}
      FROM runs r${includeArchived ? '' : ' WHERE archived=0'} ORDER BY created_at DESC${limit === undefined ? '' : ' LIMIT ?'}`;
    const rows = (limit === undefined ? this.db.prepare(sql).all() : this.db.prepare(sql).all(limit)) as Row[];
    return rows.map((r) => this.toRun(r, usage));
  }
  /** The run list for the tab: counts come from grouped queries, so the cost does not grow per run. */
  runSummaries(limit = 50, includeArchived = false): (RunDTO & { agentCount: number; pendingGates: number; pausedCount: number; errorCount: number })[] {
    const count = (sql: string) => new Map((this.db.prepare(sql).all() as Row[]).map((r) => [String(r.k), Number(r.n)]));
    const agents = count('SELECT run_id AS k, COUNT(*) AS n FROM agents GROUP BY run_id');
    const gates = count("SELECT run_id AS k, COUNT(*) AS n FROM gates WHERE status = 'pending' GROUP BY run_id");
    const paused = count("SELECT run_id AS k, COUNT(*) AS n FROM agents WHERE status = 'paused' GROUP BY run_id");
    const errors = count("SELECT run_id AS k, COUNT(*) AS n FROM agents WHERE status IN ('error','interrupted') GROUP BY run_id");
    return this.runs(limit, includeArchived).map((r) => ({
      ...r, agentCount: agents.get(r.id) ?? 0, pendingGates: gates.get(r.id) ?? 0,
      pausedCount: paused.get(r.id) ?? 0, errorCount: errors.get(r.id) ?? 0,
    }));
  }
  /** Every run led by one CloudCLI app session, including archived runs, newest first. */
  runsLedByAppSession(appSessionId: string): Pick<RunDTO, 'id' | 'status' | 'archived' | 'createdAt' | 'parentRunId' | 'planStatus' | 'kind' | 'upgradeStatus'>[] {
    return (this.db.prepare(`SELECT r.id,r.status,r.archived,r.created_at,r.parent_run_id,r.plan_status,r.kind,r.upgrade_status
      FROM runs r JOIN agents a ON a.id=r.lead_agent_id
      WHERE a.app_session_id=? ORDER BY r.created_at DESC, r.rowid DESC`).all(appSessionId) as Row[])
      .map((row) => ({
        id: String(row.id), status: String(row.status) as RunDTO['status'], archived: Number(row.archived ?? 0) === 1,
        createdAt: String(row.created_at), parentRunId: s(row.parent_run_id), planStatus: String(row.plan_status) as PlanStatus,
        kind: String(row.kind) as RunKind, upgradeStatus: String(row.upgrade_status) as UpgradeStatus,
      }));
  }
  runCount(includeArchived = true): number { return Number((this.db.prepare(`SELECT COUNT(*) AS n FROM runs${includeArchived ? '' : ' WHERE archived=0'}`).get() as Row).n); }
  archivedRunCount(): number { return Number((this.db.prepare('SELECT COUNT(*) AS n FROM runs WHERE archived=1').get() as Row).n); }
  /** Lead agent ids of every run (cheap: no usage). */
  leadIds(): Set<string> {
    return new Set((this.db.prepare('SELECT lead_agent_id AS id FROM runs').all() as Row[]).map((r) => String(r.id)));
  }
  /** Lead session identity keyed by run, fetched in one query for state-list authorization hints. */
  leadSessionIdentities(): Map<string, { id: string; provider: Provider; providerSessionId: string | null; appSessionId: string | null }> {
    return new Map((this.db.prepare(`SELECT r.id AS run_id,a.id,a.provider,a.provider_session_id,a.app_session_id
      FROM runs r JOIN agents a ON a.id=r.lead_agent_id`).all() as Row[]).map((row) => [String(row.run_id), {
      id: String(row.id), provider: String(row.provider) as Provider, providerSessionId: s(row.provider_session_id),
      appSessionId: s(row.app_session_id),
    }]));
  }
  /** Single source of truth for whether an actor agent belongs to the same CloudCLI session as a run's lead. */
  canManageRun(runId: string, actorAgentId: string): boolean {
    const run = this.run(runId);
    const actor = this.agent(actorAgentId);
    const owner = run && this.agent(run.leadAgentId);
    return sameSessionIdentity(actor, owner);
  }
  // ── trusted repo commands (worktree setup / verify) ──────────────
  isCommandTrusted(repoKey: string, kind: 'setup' | 'verify', commandHash: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM trusted_commands WHERE repo_key=? AND kind=? AND command_hash=?').get(repoKey, kind, commandHash);
  }
  trustCommand(repoKey: string, kind: 'setup' | 'verify', commandHash: string, command: string): TrustedCommandDTO {
    const approvedAt = this.ts();
    this.transaction(() => {
      this.db.prepare(`INSERT INTO trusted_commands(repo_key, kind, command_hash, command, approved_at) VALUES(?,?,?,?,?)
        ON CONFLICT(repo_key, kind, command_hash) DO UPDATE SET command=excluded.command, approved_at=excluded.approved_at`)
        .run(repoKey, kind, commandHash, command, approvedAt);
    });
    return { repoKey, kind, commandHash, command, approvedAt };
  }
  listTrustedCommands(repoKey?: string): TrustedCommandDTO[] {
    const rows = (repoKey
      ? this.db.prepare('SELECT * FROM trusted_commands WHERE repo_key=? ORDER BY approved_at DESC').all(repoKey)
      : this.db.prepare('SELECT * FROM trusted_commands ORDER BY approved_at DESC').all()) as Row[];
    return rows.map((r) => ({
      repoKey: String(r.repo_key), kind: String(r.kind) as 'setup' | 'verify',
      commandHash: String(r.command_hash), command: String(r.command), approvedAt: String(r.approved_at),
    }));
  }
  revokeTrustedCommand(repoKey: string, kind: 'setup' | 'verify', commandHash: string): boolean {
    return this.transaction(() =>
      Number(this.db.prepare('DELETE FROM trusted_commands WHERE repo_key=? AND kind=? AND command_hash=?')
        .run(repoKey, kind, commandHash).changes) > 0);
  }
  setPlanStatus(runId: string, st: PlanStatus) {
    this.db.prepare('UPDATE runs SET plan_status = ? WHERE id = ?').run(st, runId);
  }
  setRunKind(runId: string, kind: RunKind, upgradeStatus: UpgradeStatus = 'none') {
    this.db.prepare('UPDATE runs SET kind=?, upgrade_status=? WHERE id=?').run(kind, upgradeStatus, runId);
  }
  setUpgradeStatus(runId: string, status: UpgradeStatus) {
    this.db.prepare('UPDATE runs SET upgrade_status=? WHERE id=?').run(status, runId);
  }
  setAdhocIdleSince(runId: string, value: number | null) {
    this.db.prepare('UPDATE runs SET adhoc_idle_since=? WHERE id=?').run(value, runId);
  }
  setMergeStrategy(runId: string, strategy: MergeStrategyName) {
    this.db.prepare('UPDATE runs SET merge_strategy = ? WHERE id = ?').run(strategy, runId);
  }
  setRunQuotaPolicy(runId: string, providerCaps: Partial<Record<Provider, number>>,
    autoHandoffAfterMinutes: number | null, budgetTokens: number | null, eventAgentId: string | null = null): number[] {
    return this.transaction(() => {
      const current = this.db.prepare('SELECT budget_tokens FROM runs WHERE id=?').get(runId) as Row | undefined;
      const oldBudget = n(current?.budget_tokens);
      const changed = oldBudget !== budgetTokens;
      this.db.prepare(`UPDATE runs SET provider_caps=?, auto_handoff_after_minutes=?, budget_tokens=?,
        budget_warned=CASE WHEN ? THEN 0 ELSE budget_warned END,
        budget_spawn_overrides=CASE WHEN ? THEN 0 ELSE budget_spawn_overrides END WHERE id=?`)
        .run(JSON.stringify(providerCaps), autoHandoffAfterMinutes, budgetTokens, Number(changed), Number(changed), runId);
      if (!changed) return [];
      return this.clearBudgetSpawnAuthorizations(runId, eventAgentId, 'budget changed');
    });
  }
  clearBudgetSpawnAuthorizations(runId: string, eventAgentId: string | null, reason: string): number[] {
    return this.transaction(() => {
      this.db.prepare('UPDATE runs SET budget_spawn_overrides=0 WHERE id=?').run(runId);
      const rows = this.db.prepare(`SELECT g.id,g.delegation_request_id,r.lead_agent_id FROM gates g JOIN runs r ON r.id=g.run_id
        WHERE g.run_id=? AND g.kind='budget' AND g.status='pending'`).all(runId) as Row[];
      const expire = this.db.prepare("UPDATE gates SET status='expired', comment=?, decided_at=? WHERE id=? AND status='pending'");
      for (const row of rows) {
        const id = Number(row.id);
        if (!Number(expire.run(reason, this.ts(), id).changes)) continue;
        const requestId = s(row.delegation_request_id);
        if (requestId) {
          this.updateDelegationRequest(requestId, 'rejected', { error: reason });
          this.addMessage(runId, null, String(row.lead_agent_id), 'system', `Delegation ${requestId} was cancelled because ${reason}.`);
        }
        this.addEvent(runId, eventAgentId, 'gate_decided', { gate: id, kind: 'budget', status: 'expired', reason });
      }
      return rows.map((row) => Number(row.id));
    });
  }
  markBudgetWarned(runId: string): boolean {
    return Number(this.db.prepare('UPDATE runs SET budget_warned=1 WHERE id=? AND budget_warned=0').run(runId).changes) > 0;
  }
  grantBudgetSpawnOverride(runId: string) {
    this.db.prepare('UPDATE runs SET budget_spawn_overrides=budget_spawn_overrides+1 WHERE id=?').run(runId);
  }
  consumeBudgetSpawnOverride(runId: string): boolean {
    return Number(this.db.prepare(`UPDATE runs SET budget_spawn_overrides=budget_spawn_overrides-1
      WHERE id=? AND budget_spawn_overrides>0`).run(runId).changes) > 0;
  }
  hasBudgetSpawnOverride(runId: string): boolean {
    const row = this.db.prepare('SELECT budget_spawn_overrides AS n FROM runs WHERE id=?').get(runId) as Row | undefined;
    return Number(row?.n ?? 0) > 0;
  }
  setTemplate(runId: string, template: string | null) {
    this.db.prepare('UPDATE runs SET template = ? WHERE id = ?').run(template, runId);
  }
  setRunArchived(runId: string, archived: boolean) {
    this.db.prepare('UPDATE runs SET archived=?, archived_at=? WHERE id=?').run(Number(archived), archived ? this.ts() : null, runId);
  }
  runReport(runId: string): string | null {
    return s((this.db.prepare('SELECT report FROM runs WHERE id=?').get(runId) as Row | undefined)?.report);
  }
  saveRunReport(runId: string, report: string) { this.db.prepare('UPDATE runs SET report=? WHERE id=?').run(report, runId); }
  latestEndedRunForLead(provider: Provider, providerSessionId: string): RunDTO | null {
    const row = this.db.prepare(`SELECT r.*, ${WARNED_PROVIDERS_SQL} FROM runs r JOIN agents a ON a.id=r.lead_agent_id
      WHERE a.provider=? AND a.provider_session_id=? AND r.status='ended' ORDER BY r.ended_at DESC, r.created_at DESC LIMIT 1`)
      .get(provider, providerSessionId) as Row | undefined;
    return row ? this.toRun(row) : null;
  }
  latestPlan(runId: string): string | null {
    return s((this.db.prepare("SELECT payload FROM gates WHERE run_id=? AND kind='plan' ORDER BY id DESC LIMIT 1").get(runId) as Row | undefined)?.payload);
  }
  reassignAgentRun(agentId: string, runId: string) {
    this.db.prepare('UPDATE agents SET run_id=? WHERE id=?').run(runId, agentId);
    this.db.prepare("UPDATE messages SET run_id=? WHERE to_agent=? AND delivery_state IN ('queued','dispatching')").run(runId, agentId);
  }
  /** Persists the intent to end an active run (no-op otherwise). From now on nothing may start a turn in it. */
  markEnding(runId: string) {
    this.db.prepare("UPDATE runs SET ending_at = COALESCE(ending_at, ?) WHERE id = ? AND status = 'active'").run(this.ts(), runId);
  }
  /** Runs that endRun has marked, active (stop not finished) or ended: what recovery must complete. */
  markedRuns(): RunDTO[] {
    return (this.db.prepare(`SELECT r.*, ${WARNED_PROVIDERS_SQL} FROM runs r WHERE ending_at IS NOT NULL`)
      .all() as Row[]).map((r) => this.toRun(r));
  }
  /** Active runs whose stop has not finished yet, oldest first, with their age on this store's clock. */
  endingRuns(): { runId: string; endingAt: string; ageMs: number }[] {
    const now = this.now().getTime();
    return (this.db.prepare("SELECT id, ending_at FROM runs WHERE status = 'active' AND ending_at IS NOT NULL ORDER BY ending_at")
      .all() as Row[]).map((r) => ({ runId: String(r.id), endingAt: String(r.ending_at), ageMs: Math.max(0, now - Date.parse(String(r.ending_at))) }));
  }
  hasProviderWarning(runId: string, provider: Provider): boolean {
    return !!this.db.prepare(`SELECT 1 FROM events WHERE run_id = ? AND type = 'provider_warning'
      AND json_extract(data, '$.provider') = ? LIMIT 1`).get(runId, provider);
  }
  hasEvent(runId: string, type: EventType): boolean {
    return !!this.db.prepare('SELECT 1 FROM events WHERE run_id = ? AND type = ? LIMIT 1').get(runId, type);
  }
  endRun(runId: string, preserveAgents: string[] = []) {
    this.db.prepare(`UPDATE runs
      SET status = 'ended',
          ended_at = ?,
          plan_status = CASE WHEN plan_status = 'pending' THEN CASE WHEN kind = 'adhoc' THEN 'none' ELSE 'expired' END ELSE plan_status END,
          upgrade_status = CASE WHEN upgrade_status = 'pending' THEN 'none' ELSE upgrade_status END
      WHERE id = ?`).run(this.ts(), runId);
    if (!preserveAgents.length) {
      this.db.prepare("UPDATE agents SET status = 'ended' WHERE run_id = ? AND status NOT IN ('merged')").run(runId);
    } else {
      const placeholders = preserveAgents.map(() => '?').join(',');
      this.db.prepare(`UPDATE agents SET status = 'ended' WHERE run_id = ? AND status NOT IN ('merged') AND id NOT IN (${placeholders})`)
        .run(runId, ...preserveAgents);
    }
  }

  // ── agents ────────────────────────────────────────────────────────
  createAgent(a: NewAgent) {
    this.db.prepare(`INSERT INTO agents (id, run_id, role, provider, provider_session_id, app_session_id, cwd, branch,
      worktree_path, status, task, model, permission_mode, effort, writable, result_delivery_policy, reply_to_agent_id, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      a.id, a.runId, a.role, a.provider, a.providerSessionId ?? null, a.appSessionId ?? null, a.cwd,
      a.branch ?? null, a.worktreePath ?? null, a.status, a.task ?? null, a.model ?? null, a.permissionMode ?? null,
      a.effort ?? null, Number(a.writable ?? !['lead', 'helper', 'planner', 'reviewer'].includes(a.role)),
      a.resultDeliveryPolicy ?? 'batch', a.replyToAgentId ?? null, this.ts());
  }
  agent(id: string): AgentDTO | null {
    const r = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as Row | undefined;
    return r ? this.toAgent(r) : null;
  }
  /** The session's agent in its most recent run, active or ended. */
  latestAgentByProviderSession(provider: Provider, providerSessionId: string): AgentDTO | null {
    const r = this.db.prepare(`SELECT a.* FROM agents a JOIN runs r ON r.id = a.run_id
      WHERE a.provider = ? AND a.provider_session_id = ? ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1`)
      .get(provider, providerSessionId) as Row | undefined;
    return r ? this.toAgent(r) : null;
  }
  agentByProviderSession(provider: Provider, providerSessionId: string): AgentDTO | null {
    const r = this.db.prepare(`SELECT a.* FROM agents a JOIN runs r ON r.id = a.run_id
      WHERE a.provider = ? AND a.provider_session_id = ? AND r.status = 'active' AND r.ending_at IS NULL
      ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1`).get(provider, providerSessionId) as Row | undefined;
    return r ? this.toAgent(r) : null;
  }
  agentByAppSession(appSessionId: string): AgentDTO | null {
    const r = this.db.prepare(`SELECT a.* FROM agents a JOIN runs r ON r.id = a.run_id
      WHERE a.app_session_id = ? ORDER BY r.status = 'active' DESC, r.created_at DESC LIMIT 1`).get(appSessionId) as Row | undefined;
    return r ? this.toAgent(r) : null;
  }
  agents(runId: string): AgentDTO[] {
    const usage = this.agentUsages({ col: 'run_id', value: runId });
    return (this.db.prepare('SELECT * FROM agents WHERE run_id = ? ORDER BY created_at').all(runId) as Row[])
      .map((r) => this.toAgent(r, usage));
  }
  updateAgent(id: string, patch: Partial<Pick<AgentDTO,
    'providerSessionId' | 'appSessionId' | 'status' | 'result' | 'lastError' | 'worktreePath'>>) {
    const cols: Record<string, string> = {
      providerSessionId: 'provider_session_id', appSessionId: 'app_session_id', status: 'status',
      result: 'result', lastError: 'last_error', worktreePath: 'worktree_path',
    };
    const entries = Object.entries(patch).filter(([k]) => k in cols);
    if (!entries.length) return;
    this.db.prepare(`UPDATE agents SET ${entries.map(([k]) => `${cols[k]} = ?`).join(', ')} WHERE id = ?`)
      .run(...entries.map(([, v]) => (v ?? null) as string | null), id);
  }
  setAgentResult(id: string, result: { summary: string; details: string | null; files: string[]; verification: string | null; openIssues: string | null }) {
    this.db.prepare(`UPDATE agents SET result = ?, result_details = ?, result_files = ?, result_verification = ?,
      result_open_issues = ?, status = 'reported' WHERE id = ?`).run(
      result.summary, result.details, JSON.stringify(result.files), result.verification, result.openIssues, id);
  }
  resultDetails(id: string) {
    const r = this.db.prepare(`SELECT result, result_details, result_files, result_verification, result_open_issues
      FROM agents WHERE id = ?`).get(id) as Row | undefined;
    if (!r) return null;
    return { summary: s(r.result), details: s(r.result_details), files: parseStringArray(r.result_files),
      verification: s(r.result_verification), openIssues: s(r.result_open_issues) };
  }
  wasAutoEndedAfterReport(id: string): boolean {
    const r = this.db.prepare("SELECT data FROM events WHERE agent_id = ? AND type = 'agent_ended' ORDER BY id DESC LIMIT 1").get(id) as Row | undefined;
    if (!r) return false;
    const data = JSON.parse(String(r.data)) as Record<string, unknown>;
    return data.reason === 'auto' && (data.after === 'report' || data.after === 'review');
  }
  hasActiveReview(agentId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM reviews WHERE reviewer_agent = ? AND status IN ('pending','running') LIMIT 1").get(agentId);
  }
  /** Marks a worker paused until `resumeAt` (ISO). `nudge`: its resume must tell it that a turn was cut off. */
  pauseAgent(id: string, resumeAt: string, reason: string, nudge: boolean, lastError: string | null) {
    this.db.prepare(`UPDATE agents SET status = 'paused', resume_at = ?, pause_reason = ?, pause_nudge = ?, last_error = ?, paused_at=?
      WHERE id = ?`).run(resumeAt, reason, nudge ? 1 : 0, lastError, this.ts(), id);
  }
  /** Leaves the paused state (or clears stale pause data): sets `status` and forgets the resume plan. */
  clearPause(id: string, status: AgentStatus) {
    this.db.prepare('UPDATE agents SET status = ?, resume_at = NULL, pause_reason = NULL, pause_nudge = NULL, paused_at=NULL WHERE id = ?')
      .run(status, id);
  }
  pauseNudge(id: string): boolean {
    const r = this.db.prepare('SELECT pause_nudge FROM agents WHERE id = ?').get(id) as Row | undefined;
    return Number(r?.pause_nudge ?? 0) === 1;
  }
  /** Paused workers of active runs whose resume time has come (no usage queries: called on every tick). */
  pausedDue(now: Date): { id: string; runId: string }[] {
    return (this.db.prepare(`SELECT a.id, a.run_id, a.resume_at FROM agents a JOIN runs r ON r.id = a.run_id
      WHERE a.status = 'paused' AND r.status = 'active'`).all() as Row[])
      .filter((r) => !(Date.parse(String(r.resume_at)) > now.getTime())) // a missing/unreadable time is due now
      .map((r) => ({ id: String(r.id), runId: String(r.run_id) }));
  }
  autoHandoffDue(now: Date): { id: string; runId: string }[] {
    return (this.db.prepare(`SELECT a.id, a.run_id, a.paused_at, r.auto_handoff_after_minutes
      FROM agents a JOIN runs r ON r.id=a.run_id
      WHERE a.status='paused' AND a.pause_reason='usage limit' AND r.status='active'
        AND r.ending_at IS NULL AND r.auto_handoff_after_minutes IS NOT NULL`).all() as Row[])
      .filter((r) => Date.parse(String(r.paused_at)) + Number(r.auto_handoff_after_minutes) * 60_000 <= now.getTime())
      .map((r) => ({ id: String(r.id), runId: String(r.run_id) }));
  }

  // ── messages ──────────────────────────────────────────────────────
  addMessage(runId: string, from: string | null, to: string, kind: MessageDTO['kind'], body: string, gateId: number | null = null,
    deliveryPolicy: ResultDeliveryPolicy | null = null): number {
    const r = this.db.prepare('INSERT INTO messages (run_id, from_agent, to_agent, kind, body, created_at, gate_id, delivery_policy) VALUES (?,?,?,?,?,?,?,?)')
      .run(runId, from, to, kind, body, this.ts(), gateId, deliveryPolicy);
    return Number(r.lastInsertRowid);
  }
  lastGateMessage(gateId: number): MessageDTO | null {
    const r = this.db.prepare('SELECT * FROM messages WHERE gate_id = ? ORDER BY id DESC LIMIT 1').get(gateId) as Row | undefined;
    return r ? toMessage(r) : null;
  }
  /** The queued decision message of a gate, if the gate has been decided. */
  undeliveredGateMessage(gateId: number): MessageDTO | null {
    const r = this.db.prepare("SELECT * FROM messages WHERE gate_id = ? AND delivery_state = 'queued' ORDER BY id LIMIT 1")
      .get(gateId) as Row | undefined;
    return r ? toMessage(r) : null;
  }
  /** Messages waiting for delivery (not those a turn is currently carrying). */
  undelivered(agentId: string): MessageDTO[] {
    return (this.db.prepare("SELECT * FROM messages WHERE to_agent = ? AND delivery_state = 'queued' ORDER BY id").all(agentId) as Row[])
      .map(toMessage);
  }
  agentsWithUndelivered(): string[] {
    return (this.db.prepare(`SELECT DISTINCT m.to_agent AS id FROM messages m JOIN runs r ON r.id = m.run_id
      WHERE m.delivery_state = 'queued' AND r.status = 'active' AND r.ending_at IS NULL`).all() as Row[]).map((r) => String(r.id));
  }
  /** The first message ever addressed to an agent (a worker's task). */
  firstMessageId(agentId: string): number | null {
    const r = this.db.prepare('SELECT MIN(id) AS id FROM messages WHERE to_agent = ?').get(agentId) as Row | undefined;
    return r && r.id !== null && r.id !== undefined ? Number(r.id) : null;
  }
  /** Handed over directly (tool result): queued → delivered. */
  markDelivered(ids: number[]) {
    const st = this.db.prepare(`UPDATE messages SET delivery_state = 'delivered', delivered_at = ?, lease_until = NULL
      WHERE id = ? AND delivery_state != 'delivered'`);
    const ts = this.ts();
    this.transaction(() => { for (const id of ids) st.run(ts, id); });
  }
  /** queued → dispatching under a lease. Returns the ids actually claimed. */
  claimForDispatch(ids: number[], leaseUntil: number): number[] {
    const st = this.db.prepare(`UPDATE messages SET delivery_state = 'dispatching', attempts = attempts + 1, lease_until = ?
      WHERE id = ? AND delivery_state = 'queued'`);
    return this.transaction(() => ids.filter((id) => Number(st.run(leaseUntil, id).changes) > 0));
  }
  renewDispatch(ids: number[], leaseUntil: number) {
    const st = this.db.prepare("UPDATE messages SET lease_until = ? WHERE id = ? AND delivery_state = 'dispatching'");
    this.transaction(() => { for (const id of ids) st.run(leaseUntil, id); });
  }
  /** dispatching → delivered (the turn was accepted and finished). */
  completeDispatch(ids: number[]) {
    const st = this.db.prepare(`UPDATE messages SET delivery_state = 'delivered', delivered_at = ?, lease_until = NULL
      WHERE id = ? AND delivery_state = 'dispatching'`);
    const ts = this.ts();
    this.transaction(() => { for (const id of ids) st.run(ts, id); });
  }
  /** dispatching → queued (409, error, or an orphaned dispatch after a crash). */
  requeue(ids: number[]) {
    const st = this.db.prepare("UPDATE messages SET delivery_state = 'queued', lease_until = NULL WHERE id = ? AND delivery_state = 'dispatching'");
    this.transaction(() => { for (const id of ids) st.run(id); });
  }
  /** Dispatches whose lease ran out (the broker process that sent them is gone). */
  expiredDispatches(now: number): MessageDTO[] {
    return (this.db.prepare(`SELECT * FROM messages WHERE delivery_state = 'dispatching' AND (lease_until IS NULL OR lease_until < ?)
      ORDER BY id`).all(now) as Row[]).map(toMessage);
  }
  /** queued → cancelled for every message still waiting for an agent that will never take a turn again. */
  cancelQueued(agentId: string, preserveSilentResults = false): number {
    return Number(this.db.prepare(`UPDATE messages SET delivery_state = 'cancelled' WHERE to_agent = ? AND delivery_state = 'queued'
      ${preserveSilentResults ? "AND NOT (kind='result' AND delivery_policy='none')" : ''}`).run(agentId).changes);
  }
  /** Messages waiting for or carried by a turn (they need a worker slot). */
  pendingCount(agentId: string): number {
    const r = this.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE to_agent = ? AND delivery_state IN ('queued', 'dispatching')")
      .get(agentId) as Row;
    return Number(r.n);
  }
  /** Delegations that may still create a worker (an ad-hoc run must not idle out underneath them). */
  runHasOpenDelegations(runId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM delegation_requests WHERE run_id=?
      AND status IN ('created','budget_pending','spawning') LIMIT 1`).get(runId);
  }
  runHasPendingMessages(runId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM messages WHERE run_id=? AND delivery_state IN ('queued','dispatching')
      AND NOT (kind='result' AND delivery_policy='none' AND delivery_state='queued') LIMIT 1`).get(runId);
  }
  /** Whether a turn was ever started to deliver something to this agent. */
  everDispatched(agentId: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM messages WHERE to_agent = ? AND attempts > 0 LIMIT 1').get(agentId);
  }
  /** Messages currently carried by a turn, for one agent. */
  dispatching(agentId: string): MessageDTO[] {
    return (this.db.prepare("SELECT * FROM messages WHERE to_agent = ? AND delivery_state = 'dispatching' ORDER BY id").all(agentId) as Row[])
      .map(toMessage);
  }
  /** Messages addressed to `agentId` within an inclusive id range (C4 readback for folded inbox entries). */
  messagesInRange(agentId: string, fromId: number, toId: number, limit = 50): MessageDTO[] {
    return (this.db.prepare('SELECT * FROM messages WHERE to_agent = ? AND id >= ? AND id <= ? ORDER BY id LIMIT ?')
      .all(agentId, fromId, toId, limit) as Row[]).map(toMessage);
  }
  /** Agents of active runs, any status (for startup recovery). */
  activeRunAgents(): AgentDTO[] {
    const usage = this.agentUsages();
    return (this.db.prepare(`SELECT a.* FROM agents a JOIN runs r ON r.id = a.run_id WHERE r.status = 'active' ORDER BY a.created_at`)
      .all() as Row[]).map((r) => this.toAgent(r, usage));
  }
  messages(runId: string, limit = 200, before?: number | null): MessageDTO[] {
    if (before === 0) return [];
    const clause = before ? ' AND id < ?' : '';
    const args = before ? [runId, before, limit] : [runId, limit];
    return (this.db.prepare(`SELECT * FROM (SELECT * FROM messages WHERE run_id = ?${clause} ORDER BY id DESC LIMIT ?) ORDER BY id`)
      .all(...args) as Row[]).map(toMessage);
  }
  messagesAfter(runId: string, after: number, limit = 200): MessageDTO[] {
    return (this.db.prepare('SELECT * FROM messages WHERE run_id = ? AND id > ? ORDER BY id LIMIT ?')
      .all(runId, after, limit) as Row[]).map(toMessage);
  }

  // ── gates ─────────────────────────────────────────────────────────
  addGate(runId: string, kind: GateKind, requestedBy: string, subjectAgent: string | null, payload: string,
    snapshot: MergeSnapshotData | null = null, reviews: ReviewDTO[] = [], skipReviewReason: string | null = null,
    mergeStrategy: MergeStrategyName | null = null, metadata: { unreviewed?: boolean; leadDirty?: boolean;
      reviewProvider?: Provider | null; delegationRequestId?: string | null } = {}): number {
    const r = this.db.prepare(`INSERT INTO gates (run_id, kind, requested_by, subject_agent, payload, created_at,
      worker_head, lead_head, merge_base, diff_stat, name_status, snapshot_files, unified_diff, diff_truncated,
      review_rounds, skip_review_reason, merge_strategy, unreviewed, lead_dirty, review_provider, delegation_request_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      runId, kind, requestedBy, subjectAgent, payload, this.ts(), snapshot?.workerHead ?? null, snapshot?.leadHead ?? null,
      snapshot?.mergeBase ?? null, snapshot?.stat ?? null, snapshot?.nameStatus ?? null,
      snapshot ? JSON.stringify({ files: snapshot.files, baseBranch: snapshot.baseBranch, ...(snapshot.verification ? { verification: snapshot.verification } : {}) }) : null,
      snapshot?.diff ?? null, snapshot ? Number(snapshot.diffTruncated) : null,
      JSON.stringify(reviews), skipReviewReason, mergeStrategy, metadata.unreviewed == null ? null : Number(metadata.unreviewed),
      metadata.leadDirty == null ? null : Number(metadata.leadDirty), metadata.reviewProvider ?? null, metadata.delegationRequestId ?? null);
    return Number(r.lastInsertRowid);
  }
  pullRequest(workerId: string): PullRequestDTO | null {
    const r = this.db.prepare('SELECT * FROM pull_requests WHERE worker_id = ?').get(workerId) as Row | undefined;
    return r ? toPullRequest(r) : null;
  }
  savePullRequest(pr: PullRequestDTO) {
    this.transaction(() => { this.db.prepare(`INSERT INTO pull_requests
      (worker_id, remote, url, number, head_sha, base, state, mergeable, merge_state_status, checks, checked_at, observed_head_sha)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(worker_id) DO UPDATE SET remote=excluded.remote, url=excluded.url,
      number=excluded.number, head_sha=excluded.head_sha, base=excluded.base, state=excluded.state,
      mergeable=excluded.mergeable, merge_state_status=excluded.merge_state_status, checks=excluded.checks,
      checked_at=excluded.checked_at, observed_head_sha=excluded.observed_head_sha`).run(pr.workerId, pr.remote, pr.url, pr.number, pr.headSha, pr.base, pr.state,
      pr.mergeable, pr.mergeStateStatus, JSON.stringify(pr.checks), pr.checkedAt, pr.observedHeadSha ?? null); });
  }
  gate(id: number): GateDTO | null {
    const r = this.db.prepare('SELECT * FROM gates WHERE id = ?').get(id) as Row | undefined;
    return r ? toGate(r) : null;
  }
  gatePatch(id: number): Pick<MergeSnapshotData, 'stat' | 'nameStatus' | 'diff' | 'diffTruncated'> | null {
    const r = this.db.prepare('SELECT diff_stat, name_status, unified_diff, diff_truncated FROM gates WHERE id = ? AND worker_head IS NOT NULL')
      .get(id) as Row | undefined;
    return r ? { stat: String(r.diff_stat ?? ''), nameStatus: String(r.name_status ?? ''), diff: String(r.unified_diff ?? ''), diffTruncated: Boolean(r.diff_truncated) } : null;
  }
  gates(runId: string): GateDTO[] {
    return (this.db.prepare('SELECT * FROM gates WHERE run_id = ? ORDER BY id').all(runId) as Row[]).map(toGate);
  }

  // ── reviews ──────────────────────────────────────────────────────
  addReview(runId: string, subjectWorker: string, round: number, reviewerAgent: string | null, provider: Provider,
    workerHead: string, status: ReviewStatus = 'pending'): number {
    const r = this.db.prepare(`INSERT INTO reviews
      (run_id, subject_worker, round, reviewer_agent, provider, status, worker_head, created_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(runId, subjectWorker, round, reviewerAgent, provider, status, workerHead, this.ts());
    return Number(r.lastInsertRowid);
  }
  reviews(runId: string, subjectWorker?: string): ReviewDTO[] {
    const rows = subjectWorker
      ? this.db.prepare('SELECT * FROM reviews WHERE run_id = ? AND subject_worker = ? ORDER BY round').all(runId, subjectWorker)
      : this.db.prepare('SELECT * FROM reviews WHERE run_id = ? ORDER BY id').all(runId);
    return (rows as Row[]).map(toReview);
  }

  /**
   * A compact run change token. The four id components are monotonic; the final state signature catches in-place
   * changes (agent status, delivery, gate/review decisions) which do not allocate a new row.
   */
  stateVersion(runId: string): { revision: string; eventId: number; messageId: number; gateId: number; reviewId: number } {
    const ids = this.db.prepare(`SELECT
      (SELECT COALESCE(MAX(id),0) FROM events WHERE run_id = ?) event_id,
      (SELECT COALESCE(MAX(id),0) FROM messages WHERE run_id = ?) message_id,
      (SELECT COALESCE(MAX(id),0) FROM gates WHERE run_id = ?) gate_id,
      (SELECT COALESCE(MAX(id),0) FROM reviews WHERE run_id = ?) review_id,
      (SELECT COALESCE(MAX(id),0) || ':' || COALESCE(SUM(ended_at IS NULL),0) || ':' ||
        COALESCE(SUM(usage_kind='turn'),0) || ':' || COALESCE(SUM(duration_ms),0) || ':' || COALESCE(SUM(context_tokens),0) || ':' ||
        COALESCE(SUM(context_window),0) || ':' || COALESCE(SUM(input_tokens),0) || ':' ||
        COALESCE(SUM(output_tokens),0) || ':' || COALESCE(MAX(ended_at),'') FROM turns WHERE run_id = ?) turn_state,
      (SELECT COALESCE(SUM(ended_at IS NULL),0) FROM turns WHERE run_id = ?) open_turns,
      (SELECT COUNT(*) || ':' || COALESCE(SUM(attempts),0) || ':' ||
        COALESCE(SUM(delivery_state='queued'),0) || ':' || COALESCE(SUM(delivery_state='dispatching'),0) || ':' ||
        COALESCE(SUM(delivery_state='delivered'),0) || ':' || COALESCE(SUM(delivery_state='cancelled'),0)
        FROM messages WHERE run_id = ?) message_state,
      (SELECT COUNT(*) || ':' || COALESCE(SUM(status='pending'),0) || ':' || COALESCE(SUM(status='approved'),0) || ':' ||
        COALESCE(SUM(status='rejected'),0) || ':' || COALESCE(SUM(status='failed'),0) FROM gates WHERE run_id = ?) gate_state,
      (SELECT COUNT(*) || ':' || COALESCE(SUM(status='pending'),0) || ':' || COALESCE(SUM(status='running'),0) || ':' ||
        COALESCE(SUM(status='passed'),0) || ':' || COALESCE(SUM(status='blocked'),0) || ':' || COALESCE(SUM(status='failed'),0)
        FROM reviews WHERE run_id = ?) review_state,
      (SELECT COUNT(*) || ':' || COALESCE(MAX(p.checked_at),'') || ':' || COALESCE(GROUP_CONCAT(p.state || ':' || p.mergeable || ':' || p.merge_state_status),'')
        FROM pull_requests p JOIN agents a ON a.id = p.worker_id WHERE a.run_id = ?) pr_state`)
      .get(runId, runId, runId, runId, runId, runId, runId, runId, runId, runId) as Row;
    const parts = (this.db.prepare(`SELECT id || ':' || status || ':' || COALESCE(resume_at,'') AS value
      FROM agents WHERE run_id = ? ORDER BY id`).all(runId) as Row[]).map((r) => String(r.value));
    const runState = this.db.prepare("SELECT kind || ':' || upgrade_status || ':' || COALESCE(adhoc_idle_since,'') AS value FROM runs WHERE id=?")
      .get(runId) as Row | undefined;
    const delegationState = this.db.prepare(`SELECT COUNT(*) || ':' || COALESCE(MAX(updated_at),'') || ':' ||
      COALESCE(GROUP_CONCAT(request_id || ':' || status || ':' || COALESCE(agent_id,'')), '') AS value
      FROM delegation_requests WHERE run_id=?`).get(runId) as Row;
    parts.push(String(runState?.value ?? ''), String(delegationState.value));
    parts.push(String(ids.turn_state), String(ids.message_state), String(ids.gate_state), String(ids.review_state), String(ids.pr_state));
    // Open-turn duration is derived from the clock rather than a stored column, so let it tick once per second.
    if (Number(ids.open_turns) > 0) parts.push(`clock:${Math.floor(this.now().getTime() / 1000)}`);
    const run = this.db.prepare(`SELECT status || ':' || plan_status || ':' || merge_strategy || ':' || COALESCE(ending_at,'')
      || ':' || provider_caps || ':' || COALESCE(auto_handoff_after_minutes,'') || ':' || COALESCE(budget_tokens,'')
      || ':' || budget_warned || ':' || budget_spawn_overrides AS value FROM runs WHERE id = ?`)
      .get(runId) as Row | undefined;
    parts.push(String(run?.value ?? 'missing'));
    parts.push([...this.busy].filter((id) => parts.some((p) => p.startsWith(`${id}:`))).sort().map((id) => `b:${id}`).join(','));
    let hash = 2166136261;
    for (const ch of parts.join('|')) { hash ^= ch.charCodeAt(0); hash = Math.imul(hash, 16777619); }
    const eventId = Number(ids.event_id), messageId = Number(ids.message_id), gateId = Number(ids.gate_id), reviewId = Number(ids.review_id);
    return { eventId, messageId, gateId, reviewId,
      revision: `${eventId}.${messageId}.${gateId}.${reviewId}.${(hash >>> 0).toString(36)}` };
  }
  latestReview(runId: string, subjectWorker: string): ReviewDTO | null {
    const r = this.db.prepare('SELECT * FROM reviews WHERE run_id = ? AND subject_worker = ? ORDER BY round DESC LIMIT 1')
      .get(runId, subjectWorker) as Row | undefined;
    return r ? toReview(r) : null;
  }
  reviewForReviewer(reviewerAgent: string): ReviewDTO | null {
    const r = this.db.prepare("SELECT * FROM reviews WHERE reviewer_agent = ? AND status IN ('pending','running') ORDER BY id DESC LIMIT 1")
      .get(reviewerAgent) as Row | undefined;
    return r ? toReview(r) : null;
  }
  decideReview(id: number, status: ReviewStatus, verdict: ReviewVerdict | null, findings: ReviewFinding[]): boolean {
    return Number(this.db.prepare(`UPDATE reviews SET status = ?, verdict = ?, findings = ?, decided_at = ?
      WHERE id = ? AND status IN ('pending','running')`).run(status, verdict, JSON.stringify(findings), this.ts(), id).changes) > 0;
  }
  setReviewRunning(id: number) {
    this.db.prepare("UPDATE reviews SET status = 'running' WHERE id = ? AND status = 'pending'").run(id);
  }
  updateGateReviews(id: number, reviews: ReviewDTO[]) {
    this.db.prepare('UPDATE gates SET review_rounds = ? WHERE id = ?').run(JSON.stringify(reviews), id);
  }
  bindGateDelegation(id: number, requestId: string) {
    this.db.prepare('UPDATE gates SET delegation_request_id=? WHERE id=?').run(requestId, id);
  }
  reopenGate(id: number, expectedComment: string): boolean {
    return Number(this.db.prepare(`UPDATE gates SET status='pending', comment=NULL, decided_at=NULL
      WHERE id=? AND status='expired' AND comment=?`).run(id, expectedComment).changes) > 0;
  }
  skipReview(runId: string, subjectWorker: string, round: number, provider: Provider, workerHead: string): number {
    const id = this.addReview(runId, subjectWorker, round, null, provider, workerHead, 'skipped');
    this.db.prepare('UPDATE reviews SET decided_at = ? WHERE id = ?').run(this.ts(), id);
    return id;
  }
  pendingGate(runId: string, kind: GateKind, subjectAgent: string | null): GateDTO | null {
    const r = this.db.prepare(`SELECT * FROM gates WHERE run_id = ? AND kind = ? AND status = 'pending'
      AND subject_agent IS ?`).get(runId, kind, subjectAgent) as Row | undefined;
    return r ? toGate(r) : null;
  }
  pendingUnboundBudgetGate(runId: string): GateDTO | null {
    const r = this.db.prepare(`SELECT * FROM gates WHERE run_id=? AND kind='budget' AND status='pending'
      AND delegation_request_id IS NULL ORDER BY id DESC LIMIT 1`).get(runId) as Row | undefined;
    return r ? toGate(r) : null;
  }
  /** pending → a terminal status. False when the gate was already decided (a decision is never overwritten). */
  decideGate(id: number, status: GateStatus, comment: string | null): boolean {
    return Number(this.db.prepare("UPDATE gates SET status = ?, comment = ?, decided_at = ? WHERE id = ? AND status = 'pending'")
      .run(status, comment, this.ts(), id).changes) > 0;
  }

  // ── events ────────────────────────────────────────────────────────
  addEvent(runId: string, agentId: string | null, type: EventType, data: Record<string, unknown> = {}) {
    this.db.prepare('INSERT INTO events (run_id, agent_id, type, data, created_at) VALUES (?,?,?,?,?)')
      .run(runId, agentId, type, JSON.stringify(data), this.ts());
  }
  workspaceDeleted(runId: string, agentId: string, kind: 'project' | 'session'): boolean {
    return !!this.db.prepare(`SELECT 1 FROM events WHERE run_id=? AND agent_id=? AND type='workspace_deleted'
      AND json_extract(data, '$.kind')=? LIMIT 1`).get(runId, agentId, kind);
  }
  events(runId: string, limit = 200, before?: number | null): EventDTO[] {
    if (before === 0) return [];
    const clause = before ? ' AND id < ?' : '';
    const args = before ? [runId, before, limit] : [runId, limit];
    return (this.db.prepare(`SELECT * FROM (SELECT * FROM events WHERE run_id = ?${clause} ORDER BY id DESC LIMIT ?) ORDER BY id`)
      .all(...args) as Row[]).map((r) => ({
      id: Number(r.id), runId: String(r.run_id), agentId: s(r.agent_id), type: String(r.type) as EventType,
      data: JSON.parse(String(r.data)) as Record<string, unknown>, createdAt: String(r.created_at),
    }));
  }
  eventsAfter(runId: string, after: number, limit = 200): EventDTO[] {
    return (this.db.prepare('SELECT * FROM events WHERE run_id = ? AND id > ? ORDER BY id LIMIT ?')
      .all(runId, after, limit) as Row[]).map((r) => ({
      id: Number(r.id), runId: String(r.run_id), agentId: s(r.agent_id), type: String(r.type) as EventType,
      data: JSON.parse(String(r.data)) as Record<string, unknown>, createdAt: String(r.created_at),
    }));
  }
  /** Small complete-history subset used to derive stable UI facts outside the paged timeline. */
  factEvents(runId: string): EventDTO[] {
    return (this.db.prepare(`SELECT * FROM events WHERE run_id = ? AND type IN
      ('workspace_archived','workspace_deleted','workspace_cleanup_failed','wait_start','wait_end') ORDER BY id`).all(runId) as Row[]).map((r) => ({
      id: Number(r.id), runId: String(r.run_id), agentId: s(r.agent_id), type: String(r.type) as EventType,
      data: JSON.parse(String(r.data)) as Record<string, unknown>, createdAt: String(r.created_at),
    }));
  }

  // ── turns ─────────────────────────────────────────────────────────
  /** Opens a turn row (CloudCLI accepted the turn). */
  startTurn(agentId: string, runId: string): number {
    const r = this.db.prepare('INSERT INTO turns (agent_id, run_id, started_at) VALUES (?,?,?)').run(agentId, runId, this.ts());
    return Number(r.lastInsertRowid);
  }
  /** Replaces the turn's usage with the latest usage event seen (only while the turn is open). */
  setTurnUsage(id: number, u: TurnUsage) {
    this.db.prepare(`UPDATE turns SET usage_kind = ?, context_tokens = ?, context_window = ?, input_tokens = ?, output_tokens = ?,
      cache_read_tokens = ?, cache_creation_tokens = ? WHERE id = ? AND ended_at IS NULL`).run(
      u.kind, u.contextTokens, u.contextWindow, u.inputTokens, u.outputTokens, u.cacheReadTokens, u.cacheCreationTokens, id);
  }
  /** Closes an open turn; its duration is measured from started_at. */
  finishTurn(id: number, outcome: TurnOutcome) {
    const r = this.db.prepare('SELECT started_at FROM turns WHERE id = ? AND ended_at IS NULL').get(id) as Row | undefined;
    if (!r) return;
    const now = this.now();
    const ms = Math.max(0, now.getTime() - Date.parse(String(r.started_at)));
    this.db.prepare('UPDATE turns SET ended_at = ?, duration_ms = ?, outcome = ? WHERE id = ?').run(now.toISOString(), ms, outcome, id);
  }
  /**
   * Closes every open turn not in `keep` as interrupted (the process that ran it is gone). Its duration is unknown:
   * the turn may have ended at any time before the restart. Returns the ids closed.
   */
  interruptOpenTurns(keep: Set<number> = new Set()): number[] {
    const open = (this.db.prepare('SELECT id FROM turns WHERE ended_at IS NULL').all() as Row[]).map((r) => Number(r.id))
      .filter((id) => !keep.has(id));
    const st = this.db.prepare("UPDATE turns SET ended_at = ?, outcome = 'interrupted' WHERE id = ? AND ended_at IS NULL");
    const ts = this.ts();
    this.transaction(() => { for (const id of open) st.run(ts, id); });
    return open;
  }
  turns(agentId: string) {
    return (this.db.prepare('SELECT * FROM turns WHERE agent_id = ? ORDER BY id').all(agentId) as Row[]).map((r) => ({
      id: Number(r.id), agentId: String(r.agent_id), runId: String(r.run_id), startedAt: String(r.started_at),
      endedAt: s(r.ended_at), durationMs: n(r.duration_ms), outcome: s(r.outcome) as TurnOutcome | null,
      usageKind: s(r.usage_kind) as TurnUsage['kind'] | null, contextTokens: n(r.context_tokens),
      contextWindow: n(r.context_window), inputTokens: n(r.input_tokens), outputTokens: n(r.output_tokens),
      cacheReadTokens: n(r.cache_read_tokens), cacheCreationTokens: n(r.cache_creation_tokens),
    }));
  }

  /**
   * Turn usage grouped by agent or by run, in a constant number of queries whatever the history size.
   * Sums: count, time, and the token bills of 'turn'-kind rows only. Context snapshots are never summed (they would
   * count the same conversation once per turn).
   * `filter` restricts the rows (one agent or one run); undefined = all turns.
   */
  private usageBy(by: 'agent_id' | 'run_id', filter?: { col: 'agent_id' | 'run_id'; value: string }) {
    const where = filter ? `WHERE ${filter.col} = ?` : '';
    const args = filter ? [filter.value] : [];
    const totals = this.db.prepare(`SELECT ${by} AS k, COUNT(*) AS turns, SUM(duration_ms) AS done_ms,
        SUM(CASE WHEN usage_kind = 'turn' THEN input_tokens END) AS input,
        SUM(CASE WHEN usage_kind = 'turn' THEN output_tokens END) AS output
      FROM turns ${where} GROUP BY ${by}`).all(...args) as Row[];
    const open = this.db.prepare(`SELECT ${by} AS k, started_at FROM turns
      ${where ? `${where} AND` : 'WHERE'} ended_at IS NULL`).all(...args) as Row[];
    const nowMs = this.now().getTime();
    const elapsed = (iso: unknown) => Math.max(0, nowMs - Date.parse(String(iso)));
    const out = new Map<string, RunUsageDTO & { currentTurnMs: number | null }>();
    for (const r of totals) {
      out.set(String(r.k), { turns: Number(r.turns), totalMs: n(r.done_ms), currentTurnMs: null, inputTokens: n(r.input), outputTokens: n(r.output) });
    }
    for (const r of open) {
      const u = out.get(String(r.k));
      if (!u) continue;
      const ms = elapsed(r.started_at);
      // currentTurnMs: the most recent open turn (an agent has at most one in this process).
      u.currentTurnMs = u.currentTurnMs === null ? ms : Math.min(u.currentTurnMs, ms);
      // totalMs: every open turn counts, so concurrent turns (lead + workers) all add up in a run total.
      u.totalMs = (u.totalMs ?? 0) + ms;
    }
    return out;
  }

  /** Usage of agents (all, or one run's, or one agent) in four queries. */
  agentUsages(filter?: { col: 'agent_id' | 'run_id'; value: string }): Map<string, AgentUsageDTO> {
    const totals = this.usageBy('agent_id', filter);
    const where = filter ? `AND ${filter.col} = ?` : '';
    const ctx = this.db.prepare(`SELECT agent_id, context_tokens, context_window FROM (
        SELECT agent_id, context_tokens, context_window, ROW_NUMBER() OVER (PARTITION BY agent_id ORDER BY id DESC) AS rn
        FROM turns WHERE context_tokens IS NOT NULL ${where}) WHERE rn = 1`).all(...(filter ? [filter.value] : [])) as Row[];
    const ctxBy = new Map(ctx.map((r) => [String(r.agent_id), r]));
    const out = new Map<string, AgentUsageDTO>();
    for (const [id, t] of totals) {
      const c = ctxBy.get(id);
      out.set(id, {
        turns: t.turns, totalMs: t.totalMs, currentTurnMs: t.currentTurnMs,
        lastContextTokens: n(c?.context_tokens), contextWindow: n(c?.context_window),
        inputTokens: t.inputTokens, outputTokens: t.outputTokens,
      });
    }
    return out;
  }
  agentUsage(agentId: string): AgentUsageDTO {
    return this.agentUsages({ col: 'agent_id', value: agentId }).get(agentId) ?? emptyAgentUsage();
  }
  /** Run totals (all runs, or one). */
  runUsages(runId?: string): Map<string, RunUsageDTO> {
    const out = new Map<string, RunUsageDTO>();
    for (const [k, { currentTurnMs: _, ...t }] of this.usageBy('run_id', runId ? { col: 'run_id', value: runId } : undefined)) out.set(k, t);
    return out;
  }
  runUsage(runId: string): RunUsageDTO {
    return this.runUsages(runId).get(runId) ?? emptyRunUsage();
  }

  // ── kv (settings) ─────────────────────────────────────────────────
  getJson<T>(k: string, fallback: T): T {
    const r = this.db.prepare('SELECT v FROM kv WHERE k = ?').get(k) as Row | undefined;
    return r ? (JSON.parse(String(r.v)) as T) : fallback;
  }
  setJson(k: string, v: unknown) {
    this.db.prepare('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, JSON.stringify(v));
  }

  delegationRequest(requestId: string): DelegationRequestDTO | null {
    const r = this.db.prepare('SELECT * FROM delegation_requests WHERE request_id=?').get(requestId) as Row | undefined;
    return r ? toDelegationRequest(r) : null;
  }
  delegationRequestForGate(gateId: number): DelegationRequestDTO | null {
    const r = this.db.prepare('SELECT * FROM delegation_requests WHERE gate_id=?').get(gateId) as Row | undefined;
    return r ? toDelegationRequest(r) : null;
  }
  delegationRequestsForRecovery(): (DelegationRequestDTO & { gateStatus: GateStatus | null })[] {
    return (this.db.prepare(`SELECT d.*,g.status AS gate_status FROM delegation_requests d LEFT JOIN gates g ON g.id=d.gate_id
      WHERE (d.status='budget_pending' AND g.status='approved') OR (d.status IN ('created','spawning') AND d.agent_id IS NULL)
      ORDER BY d.created_at`).all() as Row[]).map((row) => ({ ...toDelegationRequest(row),
      gateStatus: s(row.gate_status) as GateStatus | null }));
  }
  createDelegationRequest(requestId: string, runId: string, leadAgentId: string, args: Record<string, unknown>,
    status: DelegationRequestStatus = 'created'): DelegationRequestDTO {
    const ts = this.ts();
    this.transaction(() => {
      this.db.prepare(`INSERT INTO delegation_requests(request_id,run_id,lead_agent_id,args_json,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?)`).run(requestId, runId, leadAgentId, JSON.stringify(args), status, ts, ts);
      // New delegation work resets the ad-hoc idle clock before any await can let a tick end the run.
      this.db.prepare('UPDATE runs SET adhoc_idle_since=NULL WHERE id=?').run(runId);
    });
    return this.delegationRequest(requestId)!;
  }
  updateDelegationRequest(requestId: string, status: DelegationRequestStatus,
    patch: { gateId?: number | null; agentId?: string | null; error?: string | null } = {}) {
    this.db.prepare(`UPDATE delegation_requests SET status=?, gate_id=COALESCE(?,gate_id), agent_id=COALESCE(?,agent_id),
      error=?, updated_at=? WHERE request_id=?`).run(status, patch.gateId ?? null, patch.agentId ?? null, patch.error ?? null, this.ts(), requestId);
  }
  claimDelegationRequest(requestId: string): boolean {
    return Number(this.db.prepare(`UPDATE delegation_requests SET status='spawning', updated_at=?
      WHERE request_id=? AND status='budget_pending'`).run(this.ts(), requestId).changes) > 0;
  }

  // ── external_outbox (A2) ─────────────────────────────────────────
  externalOutboxStats(targetSessionId: string): { count: number; bytes: number } {
    const rows = this.db.prepare(`SELECT body FROM external_outbox WHERE target_session_id = ? AND status IN ('queued', 'dispatching')`)
      .all(targetSessionId) as Row[];
    let bytes = 0;
    for (const r of rows) bytes += Buffer.byteLength(String(r.body ?? ''), 'utf8');
    return { count: rows.length, bytes };
  }
  enqueueExternalOutbox(input: {
    targetSessionId: string; senderSessionId: string; targetProvider: Provider; targetProjectPath: string; body: string; expiresAt: string;
  }): number {
    const r = this.db.prepare(`INSERT INTO external_outbox
      (target_session_id, sender_session_id, target_provider, target_project_path, body, status, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)`)
      .run(input.targetSessionId, input.senderSessionId, input.targetProvider, input.targetProjectPath, input.body, this.ts(), input.expiresAt);
    return Number(r.lastInsertRowid);
  }
  pendingExternalOutboxTargets(): string[] {
    return (this.db.prepare(`SELECT DISTINCT target_session_id FROM external_outbox WHERE status = 'queued' ORDER BY id`).all() as Row[])
      .map((r) => String(r.target_session_id));
  }
  queuedExternalOutbox(targetSessionId: string): ExternalOutboxDTO[] {
    return (this.db.prepare(`SELECT * FROM external_outbox WHERE target_session_id = ? AND status = 'queued' ORDER BY id`).all(targetSessionId) as Row[])
      .map(toExternalOutbox);
  }
  claimExternalOutbox(ids: number[], leaseUntil: number): number[] {
    const st = this.db.prepare(`UPDATE external_outbox SET status = 'dispatching', attempts = attempts + 1, lease_until = ?
      WHERE id = ? AND status = 'queued'`);
    return this.transaction(() => ids.filter((id) => Number(st.run(leaseUntil, id).changes) > 0));
  }
  completeExternalOutbox(ids: number[]) {
    const st = this.db.prepare(`UPDATE external_outbox SET status = 'delivered', delivered_at = ?, lease_until = NULL, last_error = NULL
      WHERE id = ? AND status = 'dispatching'`);
    const ts = this.ts();
    this.transaction(() => { for (const id of ids) st.run(ts, id); });
  }
  requeueExternalOutbox(ids: number[], lastError: string | null = null) {
    const st = this.db.prepare(`UPDATE external_outbox SET status = 'queued', lease_until = NULL, last_error = ?
      WHERE id = ? AND status = 'dispatching'`);
    this.transaction(() => { for (const id of ids) st.run(lastError, id); });
  }
  requeueExpiredExternalOutboxLeases(nowMs: number): number {
    return Number(this.db.prepare(`UPDATE external_outbox SET status = 'queued', lease_until = NULL
      WHERE status = 'dispatching' AND (lease_until IS NULL OR lease_until < ?)`).run(nowMs).changes);
  }
  expireExternalOutbox(nowIso: string): ExternalOutboxDTO[] {
    return this.transaction(() => {
      const rows = (this.db.prepare(`SELECT * FROM external_outbox WHERE status = 'queued' AND expires_at <= ? ORDER BY id`).all(nowIso) as Row[])
        .map(toExternalOutbox);
      if (rows.length) {
        const st = this.db.prepare(`UPDATE external_outbox SET status = 'undeliverable', last_error = 'expired after 6 hours without delivery' WHERE id = ? AND status = 'queued'`);
        for (const r of rows) st.run(r.id);
      }
      return rows;
    });
  }
  externalOutboxById(id: number): ExternalOutboxDTO | null {
    const r = this.db.prepare('SELECT * FROM external_outbox WHERE id = ?').get(id) as Row | undefined;
    return r ? toExternalOutbox(r) : null;
  }

  private toAgent(r: Row, usage?: Map<string, AgentUsageDTO>): AgentDTO {
    return {
      id: String(r.id), runId: String(r.run_id), role: String(r.role), provider: String(r.provider) as Provider,
      providerSessionId: s(r.provider_session_id), appSessionId: s(r.app_session_id), cwd: String(r.cwd),
      branch: s(r.branch), worktreePath: s(r.worktree_path), status: String(r.status) as AgentStatus,
      writable: Number(r.writable ?? 0) === 1,
      resultDeliveryPolicy: String(r.result_delivery_policy ?? 'batch') as ResultDeliveryPolicy,
      replyToAgentId: s(r.reply_to_agent_id),
      task: s(r.task), model: s(r.model), permissionMode: s(r.permission_mode) as PermissionMode | null,
      effort: s(r.effort), result: s(r.result), resultFiles: parseStringArray(r.result_files),
      resultVerification: s(r.result_verification), resultOpenIssues: s(r.result_open_issues), lastError: s(r.last_error),
      deliveredResult: !!this.db.prepare("SELECT 1 FROM messages WHERE from_agent=? AND kind='result' AND delivery_state='delivered' LIMIT 1").get(String(r.id)),
      unmergedWarning: Number(r.writable ?? 0) === 1 && String(r.status) === 'reported' && r.worktree_path != null
        && !this.db.prepare("SELECT 1 FROM gates WHERE subject_agent=? AND kind='merge' AND status='pending' LIMIT 1").get(String(r.id)),
      resumeAt: s(r.resume_at), pauseReason: s(r.pause_reason), pausedAt: s(r.paused_at), busy: this.busy.has(String(r.id)),
      activity: (this.activity.get(String(r.id)) ?? []).map(({ ts, text }) => ({ ts, text })),
      usage: usage ? usage.get(String(r.id)) ?? emptyAgentUsage() : this.agentUsage(String(r.id)),
    };
  }

  private toRun(r: Row, usage?: Map<string, RunUsageDTO>): RunDTO {
    return {
      id: String(r.id), leadAgentId: String(r.lead_agent_id), projectPath: String(r.project_path),
      status: String(r.status) as RunDTO['status'], kind: String(r.kind ?? 'planned') as RunKind,
      upgradeStatus: String(r.upgrade_status ?? 'none') as UpgradeStatus, adhocIdleSince: n(r.adhoc_idle_since),
      planStatus: String(r.plan_status) as PlanStatus, createdAt: String(r.created_at),
      archived: Number(r.archived ?? 0) === 1, archivedAt: s(r.archived_at), parentRunId: s(r.parent_run_id),
      endedAt: s(r.ended_at),
      mergeStrategy: r.merge_strategy === 'pull_request' ? 'pull_request' : 'local',
      providerCaps: parseProviderCaps(r.provider_caps),
      autoHandoffAfterMinutes: n(r.auto_handoff_after_minutes), budgetTokens: n(r.budget_tokens),
      budgetWarned: Number(r.budget_warned ?? 0) === 1,
      warnedProviders: parseWarnedProviders(r.warned_providers),
      template: s(r.template),
      ...(r.ending_at != null && String(r.status) === 'active' ? { ending: true } : {}),
      usage: usage ? usage.get(String(r.id)) ?? emptyRunUsage() : this.runUsage(String(r.id)),
    };
  }
}

function parseStringArray(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  try { const parsed = JSON.parse(value) as unknown; return Array.isArray(parsed) ? parsed.map(String) : []; } catch { return []; }
}
function parseProviderCaps(value: unknown): Partial<Record<Provider, number>> {
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(parsed).filter(([k, v]) => isProvider(k)
      && typeof v === 'number' && Number.isInteger(v) && v >= 0)) as Partial<Record<Provider, number>>;
  } catch { return {}; }
}
/** Providers whose ToS warning this run has shown (one `provider_warning` event per provider). */
const WARNED_PROVIDERS_SQL = `(SELECT group_concat(DISTINCT json_extract(e.data, '$.provider')) FROM events e
      WHERE e.run_id=r.id AND e.type='provider_warning') AS warned_providers`;
function parseWarnedProviders(value: unknown): Provider[] {
  return typeof value === 'string' ? [...new Set(value.split(','))].filter(isProvider) : [];
}

const emptyAgentUsage = (): AgentUsageDTO => ({
  turns: 0, totalMs: null, currentTurnMs: null, lastContextTokens: null, contextWindow: null, inputTokens: null, outputTokens: null,
});
const emptyRunUsage = (): RunUsageDTO => ({ turns: 0, totalMs: null, inputTokens: null, outputTokens: null });

function toMessage(r: Row): MessageDTO {
  return {
    id: Number(r.id), runId: String(r.run_id), from: s(r.from_agent), to: String(r.to_agent),
    kind: String(r.kind) as MessageDTO['kind'], body: String(r.body), createdAt: String(r.created_at), deliveredAt: s(r.delivered_at),
    state: (r.delivery_state === undefined ? (r.delivered_at ? 'delivered' : 'queued') : String(r.delivery_state)) as DeliveryState,
    attempts: Number(r.attempts ?? 0),
    deliveryPolicy: s(r.delivery_policy) as ResultDeliveryPolicy | null,
  };
}
function toGate(r: Row): GateDTO {
  const stored = JSON.parse(String(r.snapshot_files ?? '[]')) as MergeSnapshot['files'] | { files?: MergeSnapshot['files']; baseBranch?: unknown; verification?: VerifyResultDTO | null };
  const files = Array.isArray(stored) ? stored : (stored.files ?? []);
  const baseBranch = Array.isArray(stored) || typeof stored.baseBranch !== 'string' ? undefined : stored.baseBranch;
  const verification = Array.isArray(stored) ? undefined : (stored.verification ?? undefined);
  const snapshot = r.worker_head == null ? null : {
    workerHead: String(r.worker_head), leadHead: String(r.lead_head), mergeBase: String(r.merge_base),
    baseBranch, files,
    diffTruncated: Boolean(r.diff_truncated),
    reviews: JSON.parse(String(r.review_rounds ?? '[]')) as ReviewDTO[],
    skipReviewReason: s(r.skip_review_reason),
    ...(verification ? { verification } : {}),
  };
  return {
    id: Number(r.id), runId: String(r.run_id), kind: String(r.kind) as GateKind, requestedBy: String(r.requested_by),
    subjectAgent: s(r.subject_agent), payload: String(r.payload), status: String(r.status) as GateStatus,
    comment: s(r.comment), createdAt: String(r.created_at), snapshot,
    mergeStrategy: s(r.merge_strategy) as MergeStrategyName | null,
    unreviewed: r.unreviewed == null ? undefined : Boolean(r.unreviewed),
    leadDirty: r.lead_dirty == null ? undefined : Boolean(r.lead_dirty),
    reviewProvider: s(r.review_provider) as Provider | null,
    delegationRequestId: s(r.delegation_request_id),
  };
}

function toDelegationRequest(r: Row): DelegationRequestDTO {
  let args: Record<string, unknown> = {};
  try { args = JSON.parse(String(r.args_json)) as Record<string, unknown>; } catch { /* diagnostics preserve malformed rows */ }
  return { requestId: String(r.request_id), runId: String(r.run_id), leadAgentId: String(r.lead_agent_id), args,
    status: String(r.status) as DelegationRequestStatus, gateId: n(r.gate_id), agentId: s(r.agent_id), error: s(r.error),
    createdAt: String(r.created_at), updatedAt: String(r.updated_at) };
}

export interface SessionIdentity {
  id: string;
  provider: Provider;
  providerSessionId: string | null;
  appSessionId: string | null;
}

export function sameSessionIdentity(actor: SessionIdentity | null | undefined, owner: SessionIdentity | null | undefined): boolean {
  return !!actor && !!owner && (actor.id === owner.id
    || (!!actor.providerSessionId && actor.provider === owner.provider && actor.providerSessionId === owner.providerSessionId)
    || (!!actor.appSessionId && actor.appSessionId === owner.appSessionId));
}

function toPullRequest(r: Row): PullRequestDTO {
  const storedChecks = JSON.parse(String(r.checks ?? '[]')) as unknown[];
  const marker = storedChecks.find((check) => check && typeof check === 'object'
    && typeof (check as Record<string, unknown>).__coagentObservedHeadSha === 'string') as Record<string, unknown> | undefined;
  const checks = marker ? storedChecks.filter((check) => check !== marker) : storedChecks;
  const colObserved = s(r.observed_head_sha);
  const observedHeadSha = colObserved !== null ? colObserved : (marker ? String(marker.__coagentObservedHeadSha) : null);
  return { workerId: String(r.worker_id), remote: String(r.remote), url: String(r.url), number: Number(r.number),
    headSha: String(r.head_sha), base: String(r.base), state: s(r.state), mergeable: s(r.mergeable),
    mergeStateStatus: s(r.merge_state_status), checks, checkedAt: s(r.checked_at),
    observedHeadSha };
}

function toReview(r: Row): ReviewDTO {
  return {
    id: Number(r.id), runId: String(r.run_id), subjectWorker: String(r.subject_worker), round: Number(r.round),
    reviewerAgent: s(r.reviewer_agent), provider: String(r.provider) as Provider, status: String(r.status) as ReviewStatus,
    verdict: s(r.verdict) as ReviewVerdict | null,
    findings: JSON.parse(String(r.findings ?? '[]')) as ReviewFinding[], workerHead: String(r.worker_head ?? ''),
    createdAt: String(r.created_at), decidedAt: s(r.decided_at),
  };
}

function toExternalOutbox(r: Row): ExternalOutboxDTO {
  return {
    id: Number(r.id),
    targetSessionId: String(r.target_session_id),
    senderSessionId: String(r.sender_session_id),
    targetProvider: String(r.target_provider) as Provider,
    targetProjectPath: String(r.target_project_path),
    body: String(r.body),
    status: String(r.status) as ExternalOutboxStatus,
    attempts: Number(r.attempts ?? 0),
    leaseUntil: n(r.lease_until),
    createdAt: String(r.created_at),
    expiresAt: String(r.expires_at),
    deliveredAt: s(r.delivered_at),
    lastError: s(r.last_error),
  };
}

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { acquireLeaseBeforeMigration, MIGRATIONS, pendingMigrations, SCHEMA_VERSION, schemaVersion, Store, type VersionedMigration } from '../src/broker/store.js';

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const tempFile = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-migrations-'));
  dirs.push(dir);
  return { dir, file: path.join(dir, 'coagent.db') };
};

const HOT = ['agents_run_created', 'agents_app_session', 'messages_run_id', 'messages_delivery_id', 'messages_gate_id',
  'gates_run_id', 'gates_pending_subject', 'turns_run_agent_id'];
const SNAPSHOT_COLUMNS = ['worker_head', 'lead_head', 'merge_base', 'diff_stat', 'name_status', 'snapshot_files', 'unified_diff', 'diff_truncated'];

const userVersion = (db: DatabaseSync) => (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
const schemaSql = (file: string) => {
  const db = new DatabaseSync(file, { readOnly: true });
  const rows = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
  const version = userVersion(db);
  db.close();
  return { version, rows };
};

/** A pre-ledger database (user_version 0) in the shape coagent created at historical version `version`. */
function historicalShape(file: string, version: number) {
  new Store(file).close();
  const db = new DatabaseSync(file);
  for (const index of HOT) db.exec(`DROP INDEX IF EXISTS ${index}`);
  db.exec('PRAGMA user_version = 0');
  if (version < 6) for (const column of ['resume_at', 'pause_reason', 'pause_nudge']) db.exec(`ALTER TABLE agents DROP COLUMN ${column}`);
  if (version < 5) db.exec('ALTER TABLE runs DROP COLUMN ending_at');
  if (version < 4) db.exec('DROP TABLE turns');
  else db.exec('CREATE INDEX turns_run ON turns(run_id)'); // what the turns step created before v7 replaced it
  if (version < 3) for (const column of SNAPSHOT_COLUMNS) db.exec(`ALTER TABLE gates DROP COLUMN ${column}`);
  if (version < 2) {
    db.exec('DROP INDEX IF EXISTS messages_delivery');
    for (const column of ['gate_id', 'delivery_state', 'attempts', 'lease_until']) db.exec(`ALTER TABLE messages DROP COLUMN ${column}`);
    db.exec('CREATE INDEX IF NOT EXISTS messages_inbox ON messages(to_agent, delivered_at)');
  }
  db.prepare('INSERT INTO kv(k,v) VALUES (?,?)').run('shape', String(version));
  db.close();
}

describe('versioned schema migrations', () => {
  it('elects exactly one database owner before migration and permits stale takeover', () => {
    const { file } = tempFile();
    const first = acquireLeaseBeforeMigration(file, 'first', 101, 15_000, () => true, 1_000);
    expect(first.acquired).toBe(true);
    expect(acquireLeaseBeforeMigration(file, 'second', 202, 15_000, () => true, 1_001))
      .toMatchObject({ acquired: false, owner: 'first', pid: 101 });
    expect(acquireLeaseBeforeMigration(file, 'second', 202, 15_000, () => false, 1_002).acquired).toBe(true);
  });

  it('does not back up a fresh database containing only the pre-migration lease table', () => {
    const { dir, file } = tempFile();
    expect(acquireLeaseBeforeMigration(file, 'first', 101, 15_000, () => true, 1_000).acquired).toBe(true);
    new Store(file).close();
    expect(fs.existsSync(path.join(dir, 'backups'))).toBe(false);
  });

  it('atomically excludes a live owner and fences a stale owner after takeover', () => {
    const { file } = tempFile();
    const first = new Store(file);
    const second = new Store(file);
    first.createRun('r', 'lead', '/repo');
    first.createAgent({ id: 'lead', runId: 'r', role: 'lead', provider: 'claude', cwd: '/repo', status: 'lead' });
    first.createAgent({ id: 'coder', runId: 'r', role: 'coder', provider: 'claude', cwd: '/repo', status: 'reported' });
    expect(first.acquireLease('one', 101, 15_000, () => true).acquired).toBe(true);
    expect(second.acquireLease('two', 202, 15_000, () => true)).toMatchObject({ acquired: false, owner: 'one', pid: 101 });
    expect(second.acquireLease('two', 202, 15_000, () => false).acquired).toBe(true);
    expect(() => first.setJson('must-not-write', true)).toThrow(/lease lost/);
    expect(() => first.setJson('still-must-not-write', true)).toThrow(/lease lost/);
    expect(() => first.savePullRequest({ workerId: 'coder', remote: 'origin', url: 'https://example.test/pr/1', number: 1,
      headSha: 'abc', base: 'main', state: 'OPEN', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', checks: [], checkedAt: null }))
      .toThrow(/lease lost/);
    second.setJson('owner-write', true);
    second.releaseLease();
    first.close(); second.close();
  });

  it('reinstalls lease guards when the same connection acquires a new owner', () => {
    const { file } = tempFile();
    const store = new Store(file);
    expect(store.acquireLease('one', 101, 15_000, () => false).acquired).toBe(true);
    store.releaseLease();
    expect(store.acquireLease('two', 202, 15_000, () => false).acquired).toBe(true);
    expect(() => store.setJson('new-owner-write', true)).not.toThrow();
    store.close();
  });

  it('has an ordered, gap-free, append-only ledger', () => {
    expect(MIGRATIONS.map((m) => m.version)).toEqual(Array.from({ length: SCHEMA_VERSION }, (_, i) => i + 1));
    expect(MIGRATIONS.every((m) => m.description.length > 5)).toBe(true);
  });

  it('upgrades v10 through v13 and preserves C10 data', () => {
    const { dir, file } = tempFile();
    new Store(file).close();
    const old = new DatabaseSync(file);
    old.exec('DROP TABLE operations; DROP TABLE broker_lease; PRAGMA user_version = 10');
    old.prepare('INSERT INTO kv(k,v) VALUES (?,?)').run('v10-data', 'preserved');
    old.prepare(`INSERT INTO runs(id,lead_agent_id,project_path,merge_strategy,created_at)
      VALUES('r-pr','lead-pr','/repo','pull_request','t')`).run();
    old.prepare(`INSERT INTO agents(id,run_id,role,provider,cwd,status,created_at)
      VALUES('lead-pr','r-pr','lead','claude','/repo','lead','t'),
      ('coder-pr','r-pr','coder','claude','/repo','reported','t')`).run();
    old.prepare(`INSERT INTO gates(run_id,kind,requested_by,subject_agent,payload,status,merge_strategy,created_at)
      VALUES('r-pr','merge','lead-pr','coder-pr','publish','pending','pull_request','t')`).run();
    old.prepare(`INSERT INTO pull_requests(worker_id,remote,url,number,head_sha,base,state,checks)
      VALUES('coder-pr','origin','https://example.test/pr/42',42,'reviewed-sha','main','OPEN','[]')`).run();
    expect(pendingMigrations(old)).toEqual([
      'v11: broker ownership lease and persisted operations', 'v12: plan template selected for a run',
      'v13: provider quotas and run token budgets',
      'v14: run archive reports and phase chains',
      'v15: per-worker provider configuration',
      'v16: flexible delegation runs, agents, messages and requests',
      'v17: pull request observed head column and trusted repo commands',
      'v18: external session outbox',
      'v19: expire pending plan and upgrade states on ended runs',
    ]);
    old.close();

    new Store(file).close();
    const db = new DatabaseSync(file, { readOnly: true });
    expect(userVersion(db)).toBe(SCHEMA_VERSION);
    expect(db.prepare("SELECT v FROM kv WHERE k='v10-data'").get()).toEqual({ v: 'preserved' });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='pull_requests'").get())
      .toEqual({ name: 'pull_requests' });
    expect(db.prepare("SELECT merge_strategy FROM runs WHERE id='r-pr'").get()).toEqual({ merge_strategy: 'pull_request' });
    expect(db.prepare("SELECT merge_strategy FROM gates WHERE run_id='r-pr'").get()).toEqual({ merge_strategy: 'pull_request' });
    expect(db.prepare("SELECT remote,url,number,head_sha,base,state FROM pull_requests WHERE worker_id='coder-pr'").get())
      .toEqual({ remote: 'origin', url: 'https://example.test/pr/42', number: 42, head_sha: 'reviewed-sha', base: 'main', state: 'OPEN' });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('broker_lease','operations') ORDER BY name").all())
      .toEqual([{ name: 'broker_lease' }, { name: 'operations' }]);
    expect(pendingMigrations(db)).toEqual([]);
    db.close();
    expect(fs.readdirSync(path.join(dir, 'backups'))).toHaveLength(1);
  });

  it('upgrades v8 through the v9 review schema, preserves data, and repairs its structure', () => {
    const { dir, file } = tempFile();
    new Store(file).close();
    const old = new DatabaseSync(file);
    old.exec('DROP TABLE reviews');
    old.exec('ALTER TABLE gates DROP COLUMN review_rounds');
    old.exec('ALTER TABLE gates DROP COLUMN skip_review_reason');
    old.exec('DROP TABLE operations; DROP TABLE broker_lease; PRAGMA user_version = 8');
    old.prepare('INSERT INTO kv(k,v) VALUES (?,?)').run('v8-data', 'preserved');
    expect(pendingMigrations(old)).toEqual([
      'v9: structured worker review rounds', 'v10: pull request merge strategy',
      'v11: broker ownership lease and persisted operations',
      'v12: plan template selected for a run',
      'v13: provider quotas and run token budgets',
      'v14: run archive reports and phase chains',
      'v15: per-worker provider configuration',
      'v16: flexible delegation runs, agents, messages and requests',
      'v17: pull request observed head column and trusted repo commands',
      'v18: external session outbox',
      'v19: expire pending plan and upgrade states on ended runs',
    ]);
    old.close();

    new Store(file).close();
    const db = new DatabaseSync(file, { readOnly: true });
    expect(userVersion(db)).toBe(SCHEMA_VERSION);
    expect(db.prepare("SELECT v FROM kv WHERE k='v8-data'").get()).toEqual({ v: 'preserved' });
    expect((db.prepare('PRAGMA table_info(reviews)').all() as { name: string }[]).map((x) => x.name)).toEqual(expect.arrayContaining([
      'run_id', 'subject_worker', 'round', 'reviewer_agent', 'provider', 'status', 'verdict', 'findings', 'worker_head',
      'created_at', 'decided_at',
    ]));
    expect((db.prepare('PRAGMA table_info(gates)').all() as { name: string }[]).map((x) => x.name))
      .toEqual(expect.arrayContaining(['review_rounds', 'skip_review_reason']));
    expect(pendingMigrations(db)).toEqual([]);
    db.close();
    expect(fs.readdirSync(path.join(dir, 'backups'))).toHaveLength(1);
  });

  it('upgrades v9 with run/gate strategies and pull request metadata', () => {
    const { file } = tempFile();
    new Store(file).close();
    const old = new DatabaseSync(file);
    old.exec('DROP TABLE pull_requests');
    old.exec('ALTER TABLE runs DROP COLUMN merge_strategy');
    old.exec('ALTER TABLE gates DROP COLUMN merge_strategy');
    old.exec('PRAGMA user_version = 9');
    expect(pendingMigrations(old)).toEqual([
      'v10: pull request merge strategy', 'v11: broker ownership lease and persisted operations',
      'v12: plan template selected for a run',
      'v13: provider quotas and run token budgets',
      'v14: run archive reports and phase chains',
      'v15: per-worker provider configuration',
      'v16: flexible delegation runs, agents, messages and requests',
      'v17: pull request observed head column and trusted repo commands',
      'v18: external session outbox',
      'v19: expire pending plan and upgrade states on ended runs',
    ]);
    old.close();
    const store = new Store(file);
    store.createRun('r-pr', 'lead-pr', '/repo');
    expect(store.run('r-pr')!.mergeStrategy).toBe('local');
    store.close();
    const db = new DatabaseSync(file, { readOnly: true });
    expect(userVersion(db)).toBe(SCHEMA_VERSION);
    expect((db.prepare('PRAGMA table_info(pull_requests)').all() as { name: string }[]).map((x) => x.name))
      .toEqual(expect.arrayContaining(['worker_id', 'remote', 'url', 'number', 'head_sha', 'base', 'state', 'checks']));
    db.close();
  });

  it('upgrades v12 to v13 with quota defaults and preserves the selected template', () => {
    const { file } = tempFile();
    const current = new Store(file);
    current.createRun('r', 'lead', '/repo');
    current.setTemplate('r', 'bugfix');
    current.close();
    const old = new DatabaseSync(file);
    for (const column of ['provider_caps', 'auto_handoff_after_minutes', 'budget_tokens', 'budget_warned', 'budget_spawn_overrides']) {
      old.exec(`ALTER TABLE runs DROP COLUMN ${column}`);
    }
    old.exec('ALTER TABLE agents DROP COLUMN paused_at; PRAGMA user_version = 12');
    expect(pendingMigrations(old)).toEqual(['v13: provider quotas and run token budgets', 'v14: run archive reports and phase chains',
      'v15: per-worker provider configuration', 'v16: flexible delegation runs, agents, messages and requests',
      'v17: pull request observed head column and trusted repo commands',
      'v18: external session outbox',
      'v19: expire pending plan and upgrade states on ended runs']);
    old.close();
    const upgraded = new Store(file);
    expect(upgraded.run('r')).toMatchObject({ template: 'bugfix', providerCaps: {}, autoHandoffAfterMinutes: null,
      budgetTokens: null, budgetWarned: false });
    upgraded.close();
  });

  it('upgrades v13 to v14 with archive and phase defaults', () => {
    const { file } = tempFile();
    new Store(file).close();
    const old = new DatabaseSync(file);
    old.exec('DROP INDEX runs_parent');
    for (const column of ['archived', 'archived_at', 'report', 'parent_run_id']) old.exec(`ALTER TABLE runs DROP COLUMN ${column}`);
    old.exec('PRAGMA user_version = 13');
    expect(pendingMigrations(old)).toEqual(['v14: run archive reports and phase chains', 'v15: per-worker provider configuration',
      'v16: flexible delegation runs, agents, messages and requests',
      'v17: pull request observed head column and trusted repo commands',
      'v18: external session outbox',
      'v19: expire pending plan and upgrade states on ended runs']);
    old.close();
    const upgraded = new Store(file);
    upgraded.createRun('phase-1', 'lead-1', '/repo');
    upgraded.createRun('phase-2', 'lead-2', '/repo', 'local', 'phase-1');
    expect(upgraded.run('phase-2')).toMatchObject({ parentRunId: 'phase-1', archived: false, archivedAt: null });
    upgraded.close();
  });

  it('upgrades v14 to v15 with nullable per-worker provider configuration', () => {
    const { file } = tempFile();
    const current = new Store(file);
    current.createRun('r', 'lead', '/repo');
    current.createAgent({ id: 'lead', runId: 'r', role: 'lead', provider: 'claude', cwd: '/repo', status: 'lead' });
    current.close();
    const old = new DatabaseSync(file);
    for (const column of ['model', 'permission_mode', 'effort']) old.exec(`ALTER TABLE agents DROP COLUMN ${column}`);
    old.exec('PRAGMA user_version = 14');
    expect(pendingMigrations(old)).toEqual(['v15: per-worker provider configuration',
      'v16: flexible delegation runs, agents, messages and requests',
      'v17: pull request observed head column and trusted repo commands',
      'v18: external session outbox',
      'v19: expire pending plan and upgrade states on ended runs']);
    old.close();
    const upgraded = new Store(file);
    expect(upgraded.agent('lead')).toMatchObject({ model: null, permissionMode: null, effort: null });
    upgraded.close();
  });

  it('upgrades v15 to v16 with flexible delegation defaults and writable backfill', () => {
    const { file } = tempFile();
    const current = new Store(file);
    current.createRun('r', 'lead', '/repo');
    current.createAgent({ id: 'lead', runId: 'r', role: 'lead', provider: 'claude', cwd: '/repo', status: 'lead' });
    current.createAgent({ id: 'planner', runId: 'r', role: 'planner', provider: 'claude', cwd: '/repo', status: 'idle' });
    current.createAgent({ id: 'coder', runId: 'r', role: 'coder', provider: 'codex', cwd: '/tmp/coder', status: 'idle' });
    current.close();
    const old = new DatabaseSync(file);
    old.exec('DROP TABLE delegation_requests; DROP INDEX agents_reply_to');
    for (const column of ['kind', 'upgrade_status', 'adhoc_idle_since']) old.exec(`ALTER TABLE runs DROP COLUMN ${column}`);
    for (const column of ['writable', 'result_delivery_policy', 'reply_to_agent_id']) old.exec(`ALTER TABLE agents DROP COLUMN ${column}`);
    old.exec('ALTER TABLE messages DROP COLUMN delivery_policy');
    for (const column of ['unreviewed', 'lead_dirty', 'review_provider', 'delegation_request_id']) old.exec(`ALTER TABLE gates DROP COLUMN ${column}`);
    old.exec('PRAGMA user_version = 15');
    expect(pendingMigrations(old)).toEqual([
      'v16: flexible delegation runs, agents, messages and requests',
      'v17: pull request observed head column and trusted repo commands',
      'v18: external session outbox',
      'v19: expire pending plan and upgrade states on ended runs',
    ]);
    old.close();
    const upgraded = new Store(file);
    expect(upgraded.run('r')).toMatchObject({ kind: 'planned', upgradeStatus: 'none', adhocIdleSince: null });
    expect(upgraded.agent('lead')?.writable).toBe(false);
    expect(upgraded.agent('planner')?.writable).toBe(false);
    expect(upgraded.agent('coder')?.writable).toBe(true);
    expect(upgraded.agent('coder')?.resultDeliveryPolicy).toBe('batch');
    expect(upgraded.diagnostics().schema.missingColumns).toEqual({});
    upgraded.close();
  });

  it('upgrades v16 to v17, backfilling observed_head_sha from legacy checks marker and adding trusted_commands', () => {
    const { file } = tempFile();
    const current = new Store(file);
    current.createRun('r', 'lead', '/repo');
    current.createAgent({ id: 'lead', runId: 'r', role: 'lead', provider: 'claude', cwd: '/repo', status: 'lead' });
    current.createAgent({ id: 'coder', runId: 'r', role: 'coder', provider: 'codex', cwd: '/tmp/coder', status: 'reported' });
    current.close();
    const old = new DatabaseSync(file);
    old.exec('DROP TABLE trusted_commands');
    old.exec('ALTER TABLE pull_requests DROP COLUMN observed_head_sha');
    old.prepare(`INSERT INTO pull_requests(worker_id,remote,url,number,head_sha,base,state,checks)
      VALUES('coder','origin','https://example.test/pr/5',5,'abc','main','MERGED',?)`)
      .run(JSON.stringify([{ name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }, { __coagentObservedHeadSha: 'external-sha' }]));
    old.exec('PRAGMA user_version = 16');
    expect(pendingMigrations(old)).toEqual([
      'v17: pull request observed head column and trusted repo commands',
      'v18: external session outbox',
      'v19: expire pending plan and upgrade states on ended runs',
    ]);
    old.close();

    const upgraded = new Store(file);
    const pr = upgraded.pullRequest('coder')!;
    expect(pr.observedHeadSha).toBe('external-sha');
    expect(pr.checks).toEqual([{ name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }]);
    expect(upgraded.isCommandTrusted('/repo/.git', 'setup', 'hash-1')).toBe(false);
    upgraded.trustCommand('/repo/.git', 'setup', 'hash-1', 'npm ci');
    expect(upgraded.isCommandTrusted('/repo/.git', 'setup', 'hash-1')).toBe(true);
    expect(upgraded.listTrustedCommands('/repo/.git')).toHaveLength(1);
    expect(upgraded.revokeTrustedCommand('/repo/.git', 'setup', 'hash-1')).toBe(true);
    expect(upgraded.isCommandTrusted('/repo/.git', 'setup', 'hash-1')).toBe(false);
    expect(upgraded.diagnostics().schema.missingColumns).toEqual({});
    upgraded.close();
  });

  it('upgrades v17 to v18 by creating external_outbox and its indexes', () => {
    const { file } = tempFile();
    new Store(file).close();
    const old = new DatabaseSync(file);
    old.exec('DROP TABLE external_outbox; PRAGMA user_version = 17');
    expect(pendingMigrations(old)).toEqual([
      'v18: external session outbox',
      'v19: expire pending plan and upgrade states on ended runs',
    ]);
    old.close();

    const upgraded = new Store(file);
    const id = upgraded.enqueueExternalOutbox({
      targetSessionId: 'ext-1', senderSessionId: 'lead-1', targetProvider: 'codex', targetProjectPath: '/repo',
      body: 'hello', expiresAt: '2099-01-01T00:00:00.000Z',
    });
    expect(upgraded.externalOutboxById(id)).toMatchObject({ targetSessionId: 'ext-1', status: 'queued', body: 'hello' });
    expect(upgraded.diagnostics().schema.missingColumns).toEqual({});
    upgraded.close();
  });

  it('upgrades v18 to v19 by expiring pending plan and upgrade states on ended runs only', () => {
    const { file } = tempFile();
    const current = new Store(file);
    current.createRun('ended-planned', 'lead-1', '/repo', 'local', null, 'planned');
    current.createRun('ended-adhoc', 'lead-2', '/repo', 'local', null, 'adhoc');
    current.createRun('ended-approved', 'lead-3', '/repo', 'local', null, 'planned');
    current.createRun('active-planned', 'lead-4', '/repo', 'local', null, 'planned');
    current.createRun('active-adhoc', 'lead-5', '/repo', 'local', null, 'adhoc');
    current.close();

    const old = new DatabaseSync(file);
    old.exec(`
      UPDATE runs SET status = 'ended', ended_at = '2026-01-01T00:00:00.000Z', plan_status = 'pending' WHERE id = 'ended-planned';
      UPDATE runs SET status = 'ended', ended_at = '2026-01-01T00:00:00.000Z', plan_status = 'pending', upgrade_status = 'pending' WHERE id = 'ended-adhoc';
      UPDATE runs SET status = 'ended', ended_at = '2026-01-01T00:00:00.000Z', plan_status = 'approved' WHERE id = 'ended-approved';
      UPDATE runs SET plan_status = 'pending' WHERE id = 'active-planned';
      UPDATE runs SET plan_status = 'pending', upgrade_status = 'pending' WHERE id = 'active-adhoc';
      PRAGMA user_version = 18;
    `);
    expect(pendingMigrations(old)).toEqual(['v19: expire pending plan and upgrade states on ended runs']);
    old.close();

    const upgraded = new Store(file);
    expect(upgraded.run('ended-planned')).toMatchObject({ status: 'ended', planStatus: 'expired', upgradeStatus: 'none' });
    expect(upgraded.run('ended-adhoc')).toMatchObject({ status: 'ended', planStatus: 'none', upgradeStatus: 'none' });
    expect(upgraded.run('ended-approved')).toMatchObject({ status: 'ended', planStatus: 'approved', upgradeStatus: 'none' });
    expect(upgraded.run('active-planned')).toMatchObject({ status: 'active', planStatus: 'pending', upgradeStatus: 'none' });
    expect(upgraded.run('active-adhoc')).toMatchObject({ status: 'active', planStatus: 'pending', upgradeStatus: 'pending' });
    upgraded.close();
  });

  it.each([1, 2, 3, 4, 5, 6])('upgrades the historical v%i shape, preserves data, and is idempotent', (version) => {
    const { dir, file } = tempFile();
    historicalShape(file, version);
    const before = new DatabaseSync(file, { readOnly: true });
    expect(schemaVersion(before)).toBe(version);
    before.close();

    new Store(file).close();
    const db = new DatabaseSync(file, { readOnly: true });
    expect(userVersion(db)).toBe(SCHEMA_VERSION);
    expect(db.prepare("SELECT v FROM kv WHERE k='shape'").get()).toEqual({ v: String(version) });
    expect(pendingMigrations(db)).toEqual([]);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('turns_run', 'messages_inbox')").all()).toEqual([]);
    db.close();
    expect(fs.readdirSync(path.join(dir, 'backups'))).toHaveLength(1);
    const after = schemaSql(file);
    new Store(file).close();
    expect(schemaSql(file)).toEqual(after);
    expect(fs.readdirSync(path.join(dir, 'backups'))).toHaveLength(1);
  });

  it('upgrades v7 through v9, preserving result data and adding reviews with one backup', () => {
    const { dir, file } = tempFile();
    new Store(file).close();
    const old = new DatabaseSync(file);
    old.exec('PRAGMA foreign_keys = OFF');
    for (const column of ['result_details', 'result_files', 'result_verification', 'result_open_issues']) {
      old.exec(`ALTER TABLE agents DROP COLUMN ${column}`);
    }
    old.exec('PRAGMA user_version = 7');
    old.prepare(`INSERT INTO runs (id, lead_agent_id, project_path, created_at) VALUES ('r', 'lead', '/repo', 't')`).run();
    old.prepare(`INSERT INTO agents (id, run_id, role, provider, cwd, status, result, created_at)
      VALUES ('lead', 'r', 'lead', 'claude', '/repo', 'lead', 'existing summary', 't')`).run();
    old.close();

    new Store(file).close();
    const upgraded = new DatabaseSync(file, { readOnly: true });
    expect(userVersion(upgraded)).toBe(SCHEMA_VERSION);
    expect((upgraded.prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map((x) => x.name))
      .toEqual(expect.arrayContaining(['result_details', 'result_files', 'result_verification', 'result_open_issues']));
    expect(upgraded.prepare("SELECT result FROM agents WHERE id = 'lead'").get()).toEqual({ result: 'existing summary' });
    expect(upgraded.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='reviews'").get()).toEqual({ name: 'reviews' });
    expect(pendingMigrations(upgraded)).toEqual([]);
    upgraded.close();
    expect(fs.readdirSync(path.join(dir, 'backups'))).toHaveLength(1);
    new Store(file).close();
    expect(fs.readdirSync(path.join(dir, 'backups'))).toHaveLength(1);
  });

  it('backs up only when the ledger version changes, not for same-version drift repair', () => {
    const { dir, file } = tempFile();
    new Store(file).close();
    const db = new DatabaseSync(file);
    db.exec('DROP INDEX messages_run_id');
    db.close();
    new Store(file).close();
    expect(fs.existsSync(path.join(dir, 'backups'))).toBe(false);
    const extended = [...MIGRATIONS, { version: SCHEMA_VERSION + 1, description: 'test step', up: (d: DatabaseSync) => d.exec('CREATE TABLE extra (x)') }];
    new Store(file, undefined, { migrations: extended }).close();
    expect(fs.readdirSync(path.join(dir, 'backups'))).toHaveLength(1);
  });

  it('rolls a throwing step back completely: user_version and schema stay at the last good step', () => {
    const { file } = tempFile();
    new Store(file).close();
    const v = SCHEMA_VERSION;
    const good: VersionedMigration = { version: v + 1, description: 'adds a table', up: (db) => db.exec('CREATE TABLE good (x)') };
    const bad: VersionedMigration = { version: v + 2, description: 'fails halfway', up: (db) => {
      db.exec('ALTER TABLE runs ADD COLUMN half TEXT');
      db.exec('CREATE INDEX half_idx ON runs(half)');
      throw new Error('step failed');
    } };
    expect(() => new Store(file, undefined, { migrations: [...MIGRATIONS, good, bad] })).toThrow(/step failed/);
    const db = new DatabaseSync(file, { readOnly: true });
    expect(userVersion(db)).toBe(v + 1);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name IN ('good', 'half_idx')").all()).toEqual([{ name: 'good' }]);
    expect((db.prepare('PRAGMA table_info(runs)').all() as { name: string }[]).map((c) => c.name)).not.toContain('half');
    db.close();

    // Nothing at all changes when the very first pending step fails.
    const before = schemaSql(file);
    expect(() => new Store(file, undefined, { migrations: [...MIGRATIONS, good, bad] })).toThrow(/step failed/);
    expect(schemaSql(file)).toEqual(before);
  });

  it('refuses a database from a newer coagent without touching it', () => {
    const { dir, file } = tempFile();
    new Store(file).close();
    const raw = new DatabaseSync(file);
    raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 2}`);
    raw.exec('DROP INDEX messages_run_id'); // repair must not run either
    raw.close();
    const before = schemaSql(file);
    const message = `database is from a newer coagent (v${SCHEMA_VERSION + 2}, this plugin supports v${SCHEMA_VERSION}); upgrade the plugin`;
    expect(() => new Store(file)).toThrow(message);
    expect(schemaSql(file)).toEqual(before);
    expect(fs.existsSync(path.join(dir, 'backups'))).toBe(false);
    const db = new DatabaseSync(file, { readOnly: true });
    expect(() => pendingMigrations(db)).toThrow(message);
    db.close();
  });

  it('uses the intended index for the real hot-path statements in store.ts', () => {
    const { file } = tempFile();
    const store = new Store(file);
    const seen: string[] = [];
    const prepare = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      seen.push(sql);
      return prepare.call(this, sql);
    });
    /** The statements one store call prepares. */
    const capture = (fn: () => unknown) => { seen.length = 0; fn(); return [...seen]; };
    const cases: [string, () => unknown, string][] = [
      ['agents(runId)', () => store.agents('r'), 'agents_run_created'],
      ['agents(runId) usage', () => store.agents('r'), 'turns_run_agent_id'],
      ['agentByAppSession', () => store.agentByAppSession('a'), 'agents_app_session'],
      ['messages(runId)', () => store.messages('r'), 'messages_run_id'],
      ['expiredDispatches', () => store.expiredDispatches(0), 'messages_delivery_id'],
      ['agentsWithUndelivered', () => store.agentsWithUndelivered(), 'messages_delivery_id'],
      ['lastGateMessage', () => store.lastGateMessage(1), 'messages_gate_id'],
      ['undeliveredGateMessage', () => store.undeliveredGateMessage(1), 'messages_gate_id'],
      ['gates(runId)', () => store.gates('r'), 'gates_run_id'],
      ['pendingGate', () => store.pendingGate('r', 'merge', 'w'), 'gates_pending_subject'],
      ['events(runId)', () => store.events('r'), 'events_run'],
    ];
    const db = new DatabaseSync(file, { readOnly: true });
    for (const [name, call, index] of cases) {
      const statements = capture(call).filter((sql) => /^\s*SELECT/i.test(sql));
      expect(statements.length, name).toBeGreaterThan(0);
      const plans = statements.map((sql) => (prepare.call(db, `EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[])
        .map((r) => r.detail).join('\n'));
      expect(plans.join('\n---\n'), name).toContain(`INDEX ${index}`);
    }
    db.close();
    store.close();
  });
});

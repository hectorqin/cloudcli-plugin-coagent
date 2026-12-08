import assert from 'node:assert/strict';
import { execFile as execFileCb } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, test } from 'vitest';
import { FakeCloudCli, FakeTurnError, spawnGrouped, type CallShimOptions, type FakeSession, type FakeTurn } from './fake-cloudcli.js';

const execFile = promisify(execFileCb);
const projectRoot = path.resolve(import.meta.dirname, '../..');
const shimPath = path.join(projectRoot, 'dist', 'mcp-shim.js');
const serverPath = path.join(projectRoot, 'dist', 'server.js');
const roots = new Set<string>();
const processes = new Set<BrokerProcess>();
const hosts = new Set<FakeCloudCli>();

interface BrokerProcess {
  child: ReturnType<typeof spawnGrouped>;
  port: number;
  stdout: string;
  stderr: string;
}

interface Fixture {
  root: string;
  home: string;
  dataDir: string;
  repo: string;
  fake: FakeCloudCli;
  broker: BrokerProcess;
  lead: FakeSession;
}

const killRemainingProcesses = () => {
  for (const broker of processes) {
    if (broker.child.exitCode === null && broker.child.pid) FakeCloudCli.killGroup(broker.child.pid, 'SIGKILL');
  }
};
process.once('exit', killRemainingProcesses);
process.once('SIGINT', () => { killRemainingProcesses(); process.exit(130); });
process.once('SIGTERM', () => { killRemainingProcesses(); process.exit(143); });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(fn: () => T | Promise<T>, message: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (error) { last = error; }
    await sleep(40);
  }
  throw new Error(`${message}${last ? `: ${String(last)}` : ''}`);
}

async function git(cwd: string, ...args: string[]) {
  return (await execFile('git', args, {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  })).stdout.trim();
}

function assertRegistrationAbsent(home: string) {
  assert.equal(fs.existsSync(path.join(home, '.claude.json')), false, 'broker unexpectedly registered Claude MCP');
  assert.equal(fs.existsSync(path.join(home, '.codex')), false, 'broker unexpectedly registered Codex MCP');
  assert.equal(fs.existsSync(path.join(home, '.gemini')), false, 'broker unexpectedly registered Antigravity MCP');
  assert.equal(fs.existsSync(path.join(home, '.claude', 'skills')), false, 'broker unexpectedly installed a Claude skill');
  assert.equal(fs.existsSync(path.join(home, '.agents', 'skills')), false, 'broker unexpectedly installed a Codex skill');
}

function writeInitialBrokerDb(dataDir: string) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'coagent.db'));
  db.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
  db.prepare('INSERT INTO kv (k, v) VALUES (?, ?)').run('autoRegister', 'false');
  db.close();
}

async function startBroker(fixture: Pick<Fixture, 'home' | 'dataDir'>): Promise<BrokerProcess> {
  const child = spawnGrouped(process.execPath, [serverPath], {
    cwd: projectRoot,
    env: {
      HOME: fixture.home,
      PATH: process.env.PATH,
      NODE_ENV: 'test',
      COAGENT_DATA_DIR: fixture.dataDir,
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
  let stdout = '', stderr = '';
  child.stdout!.setEncoding('utf8');
  child.stderr!.setEncoding('utf8');
  child.stdout!.on('data', (chunk) => { stdout += chunk; });
  child.stderr!.on('data', (chunk) => { stderr += chunk; });
  const processInfo = { child, port: 0, get stdout() { return stdout; }, get stderr() { return stderr; } } as BrokerProcess;
  processes.add(processInfo);
  await until(() => {
    if (child.exitCode !== null) throw new Error(`broker exited ${child.exitCode}: ${stderr}`);
    for (const line of stdout.split('\n')) {
      try {
        const ready = JSON.parse(line) as { ready?: boolean; port?: number; error?: string };
        if (ready.ready && ready.port) { processInfo.port = ready.port; return true; }
        if (ready.ready === false) throw new Error(ready.error ?? 'startup failed');
      } catch (error) {
        if (error instanceof SyntaxError) continue;
        throw error;
      }
    }
    return false;
  }, 'broker did not become ready');
  return processInfo;
}

async function stopBroker(broker: BrokerProcess, signal: NodeJS.Signals = 'SIGTERM') {
  if (broker.child.exitCode === null && broker.child.pid) FakeCloudCli.killGroup(broker.child.pid, signal);
  await Promise.race([
    new Promise<void>((resolve) => broker.child.once('exit', () => resolve())),
    sleep(2_000).then(() => {
      if (broker.child.exitCode === null && broker.child.pid) FakeCloudCli.killGroup(broker.child.pid, 'SIGKILL');
    }),
  ]);
  processes.delete(broker);
}

async function makeFixture(onTurn: (turn: FakeTurn, host: FakeCloudCli) => Promise<void>): Promise<Fixture> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-hermetic-e2e-'));
  roots.add(root);
  const home = path.join(root, 'home');
  const dataDir = path.join(root, 'state');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(repo);
  await git(repo, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'README.md'), 'fixture\n');
  await git(repo, 'add', 'README.md');
  await git(repo, '-c', 'user.name=coagent-e2e', '-c', 'user.email=e2e@localhost', 'commit', '-q', '-m', 'fixture');
  writeInitialBrokerDb(dataDir);
  fs.mkdirSync(path.join(home, '.claude-code-ui'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude-code-ui', 'plugins.json'), JSON.stringify({ coagent: { secrets: { apiKey: 'ck_e2e_test_key' } } }));
  const fake = new FakeCloudCli(home, dataDir, shimPath, onTurn);
  hosts.add(fake);
  await fake.start();
  const lead = fake.createManagedSession(repo);
  const broker = await startBroker({ home, dataDir });
  const fixture = { root, home, dataDir, repo, fake, broker, lead };
  assert.ok(path.resolve(home).startsWith(`${path.resolve(root)}${path.sep}`));
  assert.ok(path.resolve(dataDir).startsWith(`${path.resolve(root)}${path.sep}`));
  assert.notEqual(home, os.homedir());
  assert.ok(fs.existsSync(path.join(dataDir, 'runtime.json')), 'broker runtime escaped the isolated data directory');
  assertRegistrationAbsent(home);
  const setup = await until(async () => {
    const response = await fetch(`http://127.0.0.1:${broker.port}/state`, { headers: { 'x-plugin-secret-apikey': fake.apiKey } });
    const body = await response.json() as any;
    const registration = body.setup?.registration;
    return registration && Object.keys(registration).length === 6 ? registration : false;
  }, 'broker did not expose disabled registration state');
  for (const key of ['claude', 'codex', 'antigravity', 'claude-skill', 'codex-skill', 'antigravity-skill']) {
    assert.equal(setup[key], 'auto-register disabled', `${key} registration was not disabled`);
  }
  return fixture;
}

async function request(f: Fixture, pathname: string, init: RequestInit = {}) {
  const response = await fetch(`http://127.0.0.1:${f.broker.port}${pathname}`, {
    ...init,
    headers: {
      'x-plugin-secret-apikey': f.fake.apiKey,
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...init.headers,
    },
  });
  const body = await response.json() as any;
  if (!response.ok) throw new Error(`${response.status}: ${body.error ?? JSON.stringify(body)}`);
  return body;
}

async function state(f: Fixture, runId?: string) {
  return request(f, `/state${runId ? `?run=${encodeURIComponent(runId)}` : ''}`);
}

async function leadCall(f: Fixture, name: string, args: Record<string, unknown>, options?: CallShimOptions) {
  return f.fake.callShim(f.lead, name, args, options);
}

async function decidePending(f: Fixture, runId: string, kind: 'plan' | 'merge' | 'budget', approve: boolean, comment = 'hermetic e2e') {
  const gate = await until(async () => (await state(f, runId)).current.gates.find((item: any) => item.kind === kind && item.status === 'pending'), `no pending ${kind} gate`);
  return request(f, `/gates/${gate.id}`, { method: 'POST', body: JSON.stringify({ approve, comment }) });
}

async function approvePending(f: Fixture, runId: string, kind: 'plan' | 'merge' | 'budget') {
  return decidePending(f, runId, kind, true);
}

async function createRun(f: Fixture, autoReview = false) {
  await leadCall(f, 'submit_plan', { plan: 'Implement the scripted fixture change.', auto_review: autoReview });
  const summary = await until(async () => {
    const s = await state(f);
    return s.runs.find((run: any) => run.projectPath === f.repo);
  }, 'run was not created');
  await approvePending(f, summary.id, 'plan');
  await until(async () => !(await state(f, summary.id)).current.agents.find((a: any) => a.role === 'lead')?.busy, 'lead gate delivery stayed busy');
  return summary.id as string;
}

async function spawnCoder(f: Fixture) {
  const text = await leadCall(f, 'spawn_agent', { role: 'coder', provider: 'claude', task: 'Make the scripted change and report.' });
  const id = text.match(/Spawned ([\w-]+)/)?.[1];
  assert.ok(id, `could not parse worker id from ${text}`);
  return id;
}

async function reported(f: Fixture, runId: string, worker: string) {
  return until(async () => {
    const detail = (await state(f, runId)).current;
    const agent = detail.agents.find((a: any) => a.id === worker);
    return agent?.status === 'reported' && !agent.busy ? detail : false;
  }, `${worker} did not report`);
}

async function writeAndCommit(turn: FakeTurn, name: string, contents: string, message: string) {
  fs.writeFileSync(path.join(turn.session.projectPath, name), contents);
  await git(turn.session.projectPath, 'add', name);
  await git(turn.session.projectPath, '-c', 'user.name=coagent-e2e', '-c', 'user.email=e2e@localhost', 'commit', '-q', '-m', message);
}

afterEach(async () => {
  for (const broker of [...processes]) await stopBroker(broker);
  for (const host of [...hosts]) {
    expect(host.overlappingTurns).toBe(0);
    await host.close();
    hosts.delete(host);
  }
  for (const root of [...roots]) {
    assertRegistrationAbsent(path.join(root, 'home'));
    fs.rmSync(root, { recursive: true, force: true });
    roots.delete(root);
  }
});

describe('hermetic CloudCLI chain', () => {
  test('end, archive, hide, and download a persisted run report', async () => {
    const fixture = await makeFixture(async () => undefined);
    const run = await createRun(fixture);
    await request(fixture, `/runs/${run}/end`, { method: 'POST', body: '{}' });
    const endedState = await state(fixture, run);
    const archived = await request(fixture, `/runs/${run}/archive`, { method: 'POST', body: JSON.stringify({ agentId: endedState.current.run.leadAgentId }) });
    expect(archived.archived).toBe(true);
    expect(archived.report).toContain(`# CoAgent run ${run}`);
    expect((await state(fixture)).runs.some((item: any) => item.id === run)).toBe(false);
    expect((await request(fixture, `/state?archived=1`)).runs.some((item: any) => item.id === run)).toBe(true);
    expect((await request(fixture, `/runs/${run}/report`)).report).toContain('## Plan');
  });

  test('new phase carries a paused worker and its automatic resume', async () => {
    const fixture = await makeFixture(async (turn, host) => {
      const id = turn.session.agentId;
      if (!id?.startsWith('coder-')) return;
      if (turn.session.turns === 1) throw new FakeTurnError("You've hit your usage limit; try again later");
      await host.callShim(turn.session, 'report_result', { agent_id: id, summary: 'Resumed in the next phase.' });
    });
    const run = await createRun(fixture);
    await request(fixture, '/config', { method: 'PUT', body: JSON.stringify({ quotaBackoffMinutes: 0.02 }) });
    const worker = await spawnCoder(fixture);
    await until(async () => (await state(fixture, run)).current.agents.find((a: any) => a.id === worker)?.status === 'paused', 'worker never paused');
    const response = await leadCall(fixture, 'submit_plan', { continue_from: run, plan: 'Continue after the quota pause.', carry_over: [worker] });
    const next = response.match(/Started ([\w-]+) from/)?.[1];
    assert.ok(next, `could not parse next phase from ${response}`);
    await approvePending(fixture, next, 'plan');
    const detail = await reported(fixture, next, worker);
    expect(detail.run.parentRunId).toBe(run);
    expect(detail.events.some((event: any) => event.type === 'resumed' && event.agentId === worker)).toBe(true);
  });

  test('a run-level provider cap rejects an over-cap spawn through the real shim and broker', async () => {
    const fixture = await makeFixture(async () => undefined);
    await leadCall(fixture, 'submit_plan', { plan: 'cap scenario', provider_caps: { claude: 0 } });
    const summary = await until(async () => (await state(fixture)).runs.find((run: any) => run.projectPath === fixture.repo), 'run was not created');
    await approvePending(fixture, summary.id, 'plan');
    await until(async () => !(await state(fixture, summary.id)).current.agents.find((a: any) => a.role === 'lead')?.busy,
      'lead gate delivery stayed busy');
    await expect(leadCall(fixture, 'spawn_agent', { role: 'coder', provider: 'claude', task: 'must be capped' }))
      .rejects.toThrow(/claude concurrency cap reached \(0\/0 working\).*another available provider/i);
    expect((await state(fixture, summary.id)).current.agents).toHaveLength(1);
  });

  test('happy path: plan, worker worktree, review, merge and cleanup', async () => {
    const fixture = await makeFixture(async (turn, host) => {
      if (!turn.session.agentId) return;
      if (turn.session.agentId.startsWith('coder-')) {
        await writeAndCommit(turn, 'hello.txt', 'hello from hermetic e2e\n', 'feat: add hello fixture');
        await host.callShim(turn.session, 'report_result', {
          agent_id: turn.session.agentId, summary: 'Added the hello fixture.', files: ['hello.txt'], verification: 'committed',
        });
      } else if (turn.session.agentId.startsWith('reviewer-')) {
        await host.callShim(turn.session, 'report_review', { agent_id: turn.session.agentId, verdict: 'pass', findings: [] });
      }
    });
    const run = await createRun(fixture);
    const worker = await spawnCoder(fixture);
    const before = await reported(fixture, run, worker);
    const beforeWorker = before.agents.find((a: any) => a.id === worker);
    const worktree = beforeWorker.worktreePath as string;
    const branch = beforeWorker.branch as string;
    expect(await leadCall(fixture, 'wait_for_agents', { agents: [worker], mode: 'all' })).toContain(`Waited on: ${worker}`);
    await leadCall(fixture, 'request_review', { worker, provider: 'codex' });
    await until(async () => (await state(fixture, run)).current.reviews.some((review: any) => review.subjectWorker === worker && review.status === 'passed'), 'review did not pass');
    await leadCall(fixture, 'request_merge', { worker });
    await approvePending(fixture, run, 'merge');
    const merged = await until(async () => {
      const detail = (await state(fixture, run)).current;
      const pending = detail.messages.some((message: any) => ['queued', 'dispatching'].includes(message.state));
      return detail.agents.find((a: any) => a.id === worker)?.status === 'merged' && !pending ? detail : false;
    }, 'worker did not merge');
    expect(fs.readFileSync(path.join(fixture.repo, 'hello.txt'), 'utf8')).toBe('hello from hermetic e2e\n');
    expect(fs.existsSync(worktree)).toBe(false);
    expect((await git(fixture.repo, 'worktree', 'list', '--porcelain'))).not.toContain(worktree);
    expect(await git(fixture.repo, 'log', 'main', '--format=%s')).toContain('feat: add hello fixture');
    expect(await git(fixture.repo, 'branch', '--list', branch)).toContain(branch);
    expect(merged.agents.find((agent: any) => agent.id === worker).worktreePath).toBeNull();
    expect(merged.messages.some((message: any) => ['queued', 'dispatching'].includes(message.state))).toBe(false);
  });

  test('blocking review sends rework, then a second review passes', async () => {
    let reviews = 0;
    const fixture = await makeFixture(async (turn, host) => {
      const id = turn.session.agentId;
      if (!id) return;
      if (id.startsWith('coder-')) {
        if (turn.session.turns === 1) await writeAndCommit(turn, 'answer.txt', 'bad\n', 'feat: initial answer');
        else await writeAndCommit(turn, 'answer.txt', 'good\n', 'fix: address review');
        await host.callShim(turn.session, 'report_result', { agent_id: id, summary: `Reported revision ${turn.session.turns}.`, files: ['answer.txt'] });
      } else if (id.startsWith('reviewer-')) {
        reviews++;
        await host.callShim(turn.session, 'report_review', reviews === 1
          ? { agent_id: id, verdict: 'block', findings: [{ severity: 'high', file: 'answer.txt', line: 1, problem: 'Wrong value.', fix: 'Use good.' }] }
          : { agent_id: id, verdict: 'pass', findings: [] });
      }
    });
    const run = await createRun(fixture);
    const worker = await spawnCoder(fixture);
    await reported(fixture, run, worker);
    await leadCall(fixture, 'request_review', { worker, provider: 'claude' });
    await until(async () => {
      const detail = (await state(fixture, run)).current;
      const coderSession = [...fixture.fake.sessions.values()].find((session) => session.agentId === worker);
      return detail.reviews.some((review: any) => review.status === 'blocked') && coderSession && coderSession.turns >= 2
        && detail.agents.find((a: any) => a.id === worker)?.status === 'reported';
    }, 'rework was not delivered and reported');
    await leadCall(fixture, 'request_review', { worker, provider: 'claude' });
    await until(async () => (await state(fixture, run)).current.reviews.filter((review: any) => review.subjectWorker === worker).at(-1)?.status === 'passed', 'second review did not pass');
    expect(fs.readFileSync(path.join((await state(fixture, run)).current.agents.find((a: any) => a.id === worker).worktreePath, 'answer.txt'), 'utf8')).toBe('good\n');
  });

  test('usage limit pauses and auto-resumes after an injected short backoff', async () => {
    const fixture = await makeFixture(async (turn, host) => {
      const id = turn.session.agentId;
      if (!id?.startsWith('coder-')) return;
      if (turn.session.turns === 1) throw new FakeTurnError("You've hit your usage limit; try again later");
      await host.callShim(turn.session, 'report_result', { agent_id: id, summary: 'Finished after automatic quota resume.' });
    });
    const run = await createRun(fixture);
    await request(fixture, '/config', { method: 'PUT', body: JSON.stringify({ quotaBackoffMinutes: 0.001 }) });
    const worker = await spawnCoder(fixture);
    await until(async () => (await state(fixture, run)).current.agents.find((a: any) => a.id === worker)?.status === 'paused', 'worker never paused');
    const detail = await reported(fixture, run, worker);
    expect(detail.events.some((event: any) => event.type === 'paused' && event.agentId === worker)).toBe(true);
    expect(detail.events.some((event: any) => event.type === 'resumed' && event.agentId === worker)).toBe(true);
    expect([...fixture.fake.sessions.values()].find((session) => session.agentId === worker)?.turns).toBe(2);
  });

  test('kill -9 recovery preserves queued messages and a live owner excludes a second broker', async () => {
    let release!: () => void;
    const hung = new Promise<void>((resolve) => { release = resolve; });
    const fixture = await makeFixture(async (turn, host) => {
      const id = turn.session.agentId;
      if (!id?.startsWith('coder-')) return;
      if (turn.session.turns === 1) { await hung; return; }
      await host.callShim(turn.session, 'report_result', { agent_id: id, summary: 'Recovered without replaying queued messages.' });
    });
    const run = await createRun(fixture);
    const worker = await spawnCoder(fixture);
    await until(() => [...fixture.fake.sessions.values()].find((session) => session.agentId === worker)?.processing, 'worker did not enter its turn');
    await leadCall(fixture, 'send_message', { to: worker, body: 'queued-once' });
    await stopBroker(fixture.broker, 'SIGKILL');
    release();
    await until(() => ![...fixture.fake.sessions.values()].find((session) => session.agentId === worker)?.processing, 'fake session stayed processing');
    fixture.broker = await startBroker(fixture);
    await until(async () => (await state(fixture, run)).current.agents.find((a: any) => a.id === worker)?.status === 'interrupted', 'worker was not recovered as interrupted');
    let detail = (await state(fixture, run)).current;
    expect(detail.messages.filter((message: any) => message.body === 'queued-once')).toHaveLength(1);
    await leadCall(fixture, 'send_message', { to: worker, body: 'resume-once' });
    detail = await reported(fixture, run, worker);
    expect(detail.messages.filter((message: any) => message.body === 'queued-once')).toHaveLength(1);
    expect(detail.messages.filter((message: any) => message.body === 'resume-once')).toHaveLength(1);
    const recoveryPrompt = fixture.fake.turns.find((turn) => turn.session.agentId === worker && turn.message.includes('queued-once'))?.message ?? '';
    expect(recoveryPrompt.match(/queued-once/g)).toHaveLength(1);
    expect(recoveryPrompt.match(/resume-once/g)).toHaveLength(1);
    expect(recoveryPrompt).not.toContain('Make the scripted change and report.');
    expect(fixture.fake.turns.filter((turn) => turn.session.agentId === worker)).toHaveLength(2);

    const child = spawnGrouped(process.execPath, [serverPath], {
      cwd: projectRoot,
      env: { HOME: fixture.home, PATH: process.env.PATH, NODE_ENV: 'test', COAGENT_DATA_DIR: fixture.dataDir,
        GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    });
    let output = '';
    child.stdout!.setEncoding('utf8'); child.stdout!.on('data', (chunk) => { output += chunk; });
    await until(() => child.exitCode !== null, 'excluded broker did not exit');
    expect(child.exitCode).toBe(0);
    expect(output).toContain('database lease held by live broker');
    expect(output).toContain('this respawn is excluded');
  });

  test('graceful broker shutdown releases the lease for immediate redeploy handover', async () => {
    const fixture = await makeFixture(async () => undefined);
    const run = await createRun(fixture);
    await stopBroker(fixture.broker, 'SIGTERM');
    fixture.broker = await startBroker(fixture);
    expect((await state(fixture, run)).current.run.id).toBe(run);
  });

  test('a stale runtime naming an unrelated live pid does not block startup', async () => {
    const fixture = await makeFixture(async () => undefined);
    const run = await createRun(fixture);
    await stopBroker(fixture.broker, 'SIGTERM');
    fs.writeFileSync(path.join(fixture.dataDir, 'runtime.json'), JSON.stringify({
      pid: process.ppid, instance: 'stale-reused-pid', port: 1, token: 'stale', protocol: 1,
    }));
    fixture.broker = await startBroker(fixture);
    expect((await state(fixture, run)).current.run.id).toBe(run);
    const runtime = JSON.parse(fs.readFileSync(path.join(fixture.dataDir, 'runtime.json'), 'utf8')) as Record<string, unknown>;
    expect(runtime).toMatchObject({ pid: fixture.broker.child.pid, lockVersion: 1 });
    expect(runtime.startTicks).toEqual(expect.any(String));
  });

  test('a broker orphaned by a kill -9 host exits and a fresh host spawn becomes ready', async () => {
    const fixture = await makeFixture(async () => undefined);
    const run = await createRun(fixture);
    await stopBroker(fixture.broker, 'SIGTERM');

    const wrapperCode = `const {spawn}=require('node:child_process');`
      + `spawn(process.execPath,[process.argv[1]],{env:process.env,stdio:['ignore','inherit','inherit']});`
      + `setInterval(()=>{},1000);`;
    const child = spawnGrouped(process.execPath, ['-e', wrapperCode, serverPath], {
      cwd: projectRoot,
      env: { HOME: fixture.home, PATH: process.env.PATH, NODE_ENV: 'test', COAGENT_DATA_DIR: fixture.dataDir,
        GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
    });
    let stdout = '', stderr = '';
    child.stdout!.setEncoding('utf8'); child.stderr!.setEncoding('utf8');
    child.stdout!.on('data', (chunk) => { stdout += chunk; }); child.stderr!.on('data', (chunk) => { stderr += chunk; });
    const wrapped = { child, port: 0, get stdout() { return stdout; }, get stderr() { return stderr; } } as BrokerProcess;
    processes.add(wrapped);
    await until(() => {
      for (const line of stdout.split('\n')) {
        try { const ready = JSON.parse(line) as { ready?: boolean; port?: number }; if (ready.ready && ready.port) {
          wrapped.port = ready.port; return true;
        } } catch { /* log line */ }
      }
      return false;
    }, 'wrapped broker did not become ready');
    fixture.broker = wrapped;
    const orphanPid = Number((JSON.parse(fs.readFileSync(path.join(fixture.dataDir, 'runtime.json'), 'utf8')) as { pid: number }).pid);

    process.kill(child.pid!, 'SIGKILL'); // kill only the host wrapper, leaving its broker child orphaned
    await until(() => child.exitCode !== null || child.signalCode !== null, 'host wrapper did not die');
    processes.delete(wrapped);
    fixture.broker = await startBroker(fixture); // startup lock notices reparenting and retires the orphan
    expect((await state(fixture, run)).current.run.id).toBe(run);
    await until(() => {
      try { process.kill(orphanPid, 0); return false; } catch { return true; }
    }, 'orphan broker stayed alive');
  });

  test('accepted lead delivery is not replayed when broker dies before the response completes', async () => {
    let fixture!: Fixture;
    let entered = false;
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    fixture = await makeFixture(async (turn, host) => {
      const id = turn.session.agentId;
      if (id?.startsWith('coder-')) {
        await host.callShim(turn.session, 'report_result', { agent_id: id, summary: 'crash-window-result' });
      } else if (!id && turn.message.includes('crash-window-result')) {
        entered = true;
        await hold; // CloudCLI accepted and emitted session-id, but its response stream has not completed.
      }
    });
    const run = await createRun(fixture);
    await spawnCoder(fixture);
    await until(async () => {
      if (!entered) return false;
      const message = (await state(fixture, run)).current.messages.find((item: any) => item.body.includes('crash-window-result'));
      return message?.state === 'delivered';
    }, 'accepted delivery was not durably acknowledged');
    await stopBroker(fixture.broker, 'SIGKILL');
    release();
    fixture.broker = await startBroker(fixture);
    await sleep(500);
    expect(fixture.fake.turns.filter((turn) => !turn.session.agentId && turn.message.includes('crash-window-result'))).toHaveLength(1);
    const detail = (await state(fixture, run)).current;
    expect(detail.messages.find((message: any) => message.body.includes('crash-window-result')).state).toBe('delivered');
  });

  test('a shim tool call survives a broker restart in progress', async () => {
    const fixture = await makeFixture(async () => undefined);
    await createRun(fixture);
    await stopBroker(fixture.broker, 'SIGKILL');

    const pendingCall = leadCall(fixture, 'list_agents', {});
    await sleep(700);
    fixture.broker = await startBroker(fixture);

    await expect(pendingCall).resolves.toMatch(/lead/i);
  });

  test('a 409 busy response retries the delivery exactly once', async () => {
    const fixture = await makeFixture(async (turn, host) => {
      const id = turn.session.agentId;
      if (id?.startsWith('coder-')) {
        await host.callShim(turn.session, 'report_result', {
          agent_id: id, summary: turn.session.turns === 1 ? 'Initial delivery.' : 'Delivered after busy continuation retry.',
        });
      }
    });
    const run = await createRun(fixture);
    const worker = await spawnCoder(fixture);
    await reported(fixture, run, worker);
    await until(async () => !(await state(fixture, run)).current.agents.find((agent: any) => agent.role === 'lead')?.busy,
      'lead stayed busy after the initial result');
    fixture.fake.busyNext();
    await leadCall(fixture, 'send_message', { to: worker, body: 'retry-this-continuation' });
    const detail = await until(async () => {
      const current = (await state(fixture, run)).current;
      const session = [...fixture.fake.sessions.values()].find((item) => item.agentId === worker);
      return session?.turns === 2 && current.agents.find((agent: any) => agent.id === worker)?.status === 'reported'
        && !current.agents.find((agent: any) => agent.id === worker)?.busy ? current : false;
    }, 'busy continuation did not retry');
    const rework = detail.messages.find((message: any) => message.to === worker && message.body === 'retry-this-continuation');
    expect(rework.attempts).toBe(2);
    expect(fixture.fake.turns.filter((turn) => turn.session.agentId === worker)).toHaveLength(2);
  });

  test('delegate read-only helper creates an ad-hoc run without a plan gate, delivers result, and supports follow-up', async () => {
    const fixture = await makeFixture(async (turn, host) => {
      const id = turn.session.agentId;
      if (!id?.startsWith('reviewer-')) return;
      await host.callShim(turn.session, 'report_result', {
        agent_id: id,
        summary: turn.session.turns === 1 ? 'Initial read-only review findings.' : 'Follow-up review confirmation.',
      });
    });

    const firstReply = await leadCall(fixture, 'delegate', {
      task: 'Inspect README.md without editing.',
      provider: 'codex',
      role: 'reviewer',
    });
    expect(firstReply).toContain('# Quick delegation session');
    expect(firstReply).toContain('coagent://run/');
    const helperId = firstReply.match(/codex·(reviewer-[\w-]+)/)?.[1];
    assert.ok(helperId, `could not parse helper id from ${firstReply}`);

    const summary = await until(async () => (await state(fixture)).runs.find((r: any) => r.projectPath === fixture.repo), 'ad-hoc run not created');
    expect(summary.kind).toBe('adhoc');
    expect(summary.planStatus).toBe('none');

    const afterFirst = await until(async () => {
      const detail = (await state(fixture, summary.id)).current;
      const helper = detail.agents.find((a: any) => a.id === helperId);
      const delivered = detail.messages.find((m: any) => m.from === helperId && m.kind === 'result' && m.state === 'delivered');
      return helper?.status === 'ended' && !helper.busy && delivered ? detail : false;
    }, 'read-only helper did not auto-end and deliver result');
    expect(afterFirst.gates).toHaveLength(0);
    expect(afterFirst.agents.find((a: any) => a.id === helperId).worktreePath).toBeNull();
    expect(fixture.fake.turns.some((t) => !t.session.agentId && t.message.includes('Initial read-only review findings.'))).toBe(true);

    // Follow-up via send_message reopens the read-only helper in its existing session
    await leadCall(fixture, 'send_message', { to: helperId, body: 'Double check edge cases.' });
    await until(async () => {
      const detail = (await state(fixture, summary.id)).current;
      const helperSession = [...fixture.fake.sessions.values()].find((s) => s.agentId === helperId);
      const delivered = detail.messages.filter((m: any) => m.from === helperId && m.kind === 'result' && m.state === 'delivered');
      return helperSession?.turns === 2 && delivered.length === 2;
    }, 'follow-up on read-only helper did not complete');
    expect(fixture.fake.turns.some((t) => !t.session.agentId && t.message.includes('Follow-up review confirmation.'))).toBe(true);
  });

  test('delegate writable helper supports both direct merge and send-to-review before merge on unreviewed gates', async () => {
    const fixture = await makeFixture(async (turn, host) => {
      const id = turn.session.agentId;
      if (!id) return;
      if (id.startsWith('coder-')) {
        const filename = turn.message.includes('DIRECT_FILE') ? 'direct.txt' : 'reviewed.txt';
        await writeAndCommit(turn, filename, `from ${id}\n`, `feat: add ${filename}`);
        await host.callShim(turn.session, 'report_result', {
          agent_id: id, summary: `Added ${filename}.`, files: [filename],
        });
      } else if (id.startsWith('reviewer-')) {
        await host.callShim(turn.session, 'report_review', { agent_id: id, verdict: 'pass', findings: [] });
      }
    });

    // Path 1: Direct merge of an unreviewed ad-hoc writer
    const directReply = await leadCall(fixture, 'delegate', {
      task: 'Write DIRECT_FILE and report.',
      provider: 'antigravity',
      write: true,
    });
    const writer1 = directReply.match(/antigravity·(coder-[\w-]+)/)?.[1];
    assert.ok(writer1, `could not parse writer1 from ${directReply}`);
    const runId = (await until(async () => (await state(fixture)).runs.find((r: any) => r.projectPath === fixture.repo), 'adhoc run missing')).id as string;
    await reported(fixture, runId, writer1);
    await leadCall(fixture, 'request_merge', { worker: writer1 });
    const unreviewedGate1 = await until(
      async () => (await state(fixture, runId)).current.gates.find((g: any) => g.kind === 'merge' && g.subjectAgent === writer1 && g.status === 'pending'),
      'direct merge gate not opened',
    );
    expect(unreviewedGate1.unreviewed).toBe(true);
    await request(fixture, `/gates/${unreviewedGate1.id}`, { method: 'POST', body: JSON.stringify({ approve: true, comment: 'direct merge' }) });
    await until(async () => (await state(fixture, runId)).current.agents.find((a: any) => a.id === writer1)?.status === 'merged', 'writer1 did not merge');
    expect(fs.readFileSync(path.join(fixture.repo, 'direct.txt'), 'utf8')).toBe(`from ${writer1}\n`);

    // Path 2: Send unreviewed merge gate for cross-provider review, then merge after pass
    const reviewReply = await leadCall(fixture, 'delegate', {
      task: 'Write REVIEWED_FILE and report.',
      provider: 'antigravity',
      write: true,
    });
    const writer2 = reviewReply.match(/antigravity·(coder-[\w-]+)/)?.[1];
    assert.ok(writer2, `could not parse writer2 from ${reviewReply}`);
    await reported(fixture, runId, writer2);
    await leadCall(fixture, 'request_merge', { worker: writer2 });
    const unreviewedGate2 = await until(
      async () => (await state(fixture, runId)).current.gates.find((g: any) => g.kind === 'merge' && g.subjectAgent === writer2 && g.status === 'pending'),
      'second unreviewed merge gate not opened',
    );
    expect(unreviewedGate2.unreviewed).toBe(true);
    expect(unreviewedGate2.reviewProvider).toBeTruthy();

    // Trigger "先让另一 provider 审查"
    await request(fixture, `/gates/${unreviewedGate2.id}/review`, { method: 'POST', body: '{}' });
    await until(
      async () => (await state(fixture, runId)).current.reviews.some((r: any) => r.subjectWorker === writer2 && r.status === 'passed'),
      'review triggered from merge gate did not pass',
    );
    expect((await state(fixture, runId)).current.gates.find((g: any) => g.id === unreviewedGate2.id)?.status).toBe('expired');

    await leadCall(fixture, 'request_merge', { worker: writer2 });
    const reviewedGate = await until(
      async () => (await state(fixture, runId)).current.gates.find((g: any) => g.kind === 'merge' && g.subjectAgent === writer2 && g.status === 'pending'),
      'post-review merge gate not opened',
    );
    expect(reviewedGate.unreviewed).toBe(false);
    await request(fixture, `/gates/${reviewedGate.id}`, { method: 'POST', body: JSON.stringify({ approve: true, comment: 'merged after review' }) });
    await until(async () => (await state(fixture, runId)).current.agents.find((a: any) => a.id === writer2)?.status === 'merged', 'writer2 did not merge');
    expect(fs.readFileSync(path.join(fixture.repo, 'reviewed.txt'), 'utf8')).toBe(`from ${writer2}\n`);
  });

  test('delegate over budget with wait:true supports inline elicitation chaining and non-inline tab approval', async () => {
    const fixture = await makeFixture(async (turn, host) => {
      const id = turn.session.agentId;
      if (!id?.startsWith('helper-')) return;
      if (turn.message.includes('BURN_BUDGET')) {
        turn.emit({
          kind: 'status', text: 'token_budget', provider: turn.session.provider,
          tokenBudget: { used: 150, total: 200000, inputTokens: 100, outputTokens: 50 },
        });
      }
      await host.callShim(turn.session, 'report_result', {
        agent_id: id,
        summary: turn.message.includes('INLINE_OVER') ? 'Inline budget helper completed.' : 'Tab budget helper completed.',
      });
    });

    await request(fixture, '/config', { method: 'PUT', body: JSON.stringify({ adhocBudgetTokens: 100 }) });

    // Establish usage above the 100-token ad-hoc budget
    const first = await leadCall(fixture, 'delegate', { task: 'BURN_BUDGET', provider: 'codex', wait: true });
    expect(first).toContain('Tab budget helper completed.');
    const runId = (await until(async () => (await state(fixture)).runs.find((r: any) => r.projectPath === fixture.repo), 'adhoc run missing')).id as string;
    await until(async () => {
      const usage = (await state(fixture, runId)).current.run.usage;
      return (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) >= 150;
    }, 'usage did not exceed budget');

    // 1. Inline approval (Claude with elicitation) + wait:true -> approves, fetches agentId by same request_id, emits progress, waits to completion
    const progressMessages: string[] = [];
    let elicited = 0;
    const inlineReply = await leadCall(fixture, 'delegate', {
      task: 'INLINE_OVER', provider: 'codex', wait: true,
    }, {
      onElicit: async () => {
        elicited++;
        return { action: 'accept', content: { decision: 'approve', comment: 'allow once' } };
      },
      onProgress: (p) => { if (p.message) progressMessages.push(p.message); },
    });
    expect(elicited).toBe(1);
    expect(inlineReply).toContain('Inline budget helper completed.');
    expect(progressMessages.some((m) => /helper-[\w-]+/.test(m) && m.includes(`coagent://run/${runId}`))).toBe(true);
    // Exactly 2 helpers so far (burn + inline over-budget), proving no duplicate spawn
    expect((await state(fixture, runId)).current.agents.filter((a: any) => a.role === 'helper')).toHaveLength(2);

    // 2. Non-inline client (no elicitation capability) -> returns budget gate without blocking; tab approval spawns worker once
    const nonInlineReply = await leadCall(fixture, 'delegate', { task: 'TAB_OVER', provider: 'codex', wait: true });
    expect(nonInlineReply).toMatch(/budget_pending.*gate #\d+/i);
    expect(nonInlineReply).toContain(`coagent://run/${runId}`);
    await approvePending(fixture, runId, 'budget');
    await until(async () => {
      const helpers = (await state(fixture, runId)).current.agents.filter((a: any) => a.role === 'helper');
      return helpers.length === 3 && helpers.every((h: any) => h.status === 'ended' && !h.busy);
    }, 'tab-approved over-budget helper did not spawn and finish');
  });

  test('ad-hoc run in-place upgrade reverts to adhoc on rejection and upgrades to planned on approval', async () => {
    const fixture = await makeFixture(async (turn, host) => {
      const id = turn.session.agentId;
      if (!id) return;
      if (id.startsWith('helper-') || id.startsWith('coder-')) {
        await host.callShim(turn.session, 'report_result', { agent_id: id, summary: `${id} done.` });
      }
    });

    await leadCall(fixture, 'delegate', { task: 'Initial ad-hoc check', provider: 'codex' });
    const runId = (await until(async () => (await state(fixture)).runs.find((r: any) => r.projectPath === fixture.repo), 'adhoc run missing')).id as string;
    await expect(leadCall(fixture, 'spawn_agent', { role: 'coder', provider: 'claude', task: 'blocked in adhoc' }))
      .rejects.toThrow(/Ad-hoc runs use delegate/i);

    // Submit upgrade plan -> upgrade_pending blocks delegate
    await leadCall(fixture, 'submit_plan', { plan: 'Upgrade attempt 1' });
    let runState = (await state(fixture, runId)).current.run;
    expect(runState.kind).toBe('adhoc');
    expect(runState.upgradeStatus).toBe('pending');
    expect(runState.planStatus).toBe('pending');
    await expect(leadCall(fixture, 'delegate', { task: 'blocked during upgrade', provider: 'codex' }))
      .rejects.toThrow(/waiting for plan approval/i);

    // Reject upgrade -> reverts cleanly to adhoc and delegate works again
    await decidePending(fixture, runId, 'plan', false, 'stay lightweight');
    runState = (await state(fixture, runId)).current.run;
    expect(runState.kind).toBe('adhoc');
    expect(runState.upgradeStatus).toBe('none');
    expect(runState.planStatus).toBe('none');
    await expect(leadCall(fixture, 'delegate', { task: 'Still ad-hoc after rejection', provider: 'codex' }))
      .resolves.toContain('delegated');

    // Submit upgrade plan again & approve -> atomically transitions to planned
    await leadCall(fixture, 'submit_plan', { plan: 'Upgrade attempt 2' });
    await decidePending(fixture, runId, 'plan', true, 'proceed formally');
    runState = (await state(fixture, runId)).current.run;
    expect(runState.kind).toBe('planned');
    expect(runState.upgradeStatus).toBe('none');
    expect(runState.planStatus).toBe('approved');
    await until(async () => !(await state(fixture, runId)).current.agents.find((a: any) => a.role === 'lead')?.busy, 'lead delivery stayed busy');

    // Planned run accepts spawn_agent and read-only delegate, but rejects writable delegate
    await expect(leadCall(fixture, 'delegate', { task: 'writable rejected in planned', write: true, provider: 'codex' }))
      .rejects.toThrow(/use spawn_agent/i);
    await expect(leadCall(fixture, 'delegate', { task: 'read-only allowed in planned', provider: 'codex' }))
      .resolves.toContain('delegated');
    const spawned = await leadCall(fixture, 'spawn_agent', { role: 'coder', provider: 'claude', task: 'Formal planned task' });
    expect(spawned).toMatch(/Spawned coder-/);
  });
});

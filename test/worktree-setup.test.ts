import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Broker } from '../src/broker/broker.js';
import type { CloudCli, SendInput, SessionInfo } from '../src/broker/cloudcli.js';
import { Git } from '../src/broker/git.js';
import { filePrompts } from '../src/broker/prompts.js';
import { Store } from '../src/broker/store.js';
import { hashCommand, parseWorktreeConfig, WorktreeSetupService } from '../src/broker/worktree-setup.js';

const PROMPTS = path.resolve('prompts');
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function initRepo(dir: string) {
  const sh = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  sh('init', '-b', 'main');
  sh('config', 'user.email', 'test@example.com');
  sh('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n');
  sh('add', '.');
  sh('commit', '-m', 'init');
}

class MiniCloudCli implements CloudCli {
  sessions: Record<string, SessionInfo> = {};
  apiKeyConfigured() { return true; }
  verifyApiKey() { return true; }
  async saveApiKey() {}
  async capabilities() { return { permissionModes: ['bypassPermissions', 'default'], unattended: true, sessionStatus: true, childSessions: false }; }
  sessionByProviderId(id: string) { return Object.values(this.sessions).find((s) => s.providerSessionId === id) ?? null; }
  sessionByAppId(id: string) { return this.sessions[id] ?? null; }
  async sessionStatus() { return { processing: false }; }
  async send(input: SendInput, onApp?: (id: string) => void) {
    const id = input.sessionId ?? `app-${Math.random().toString(16).slice(2, 8)}`;
    if (!this.sessions[id]) this.sessions[id] = { appSessionId: id, providerSessionId: `prov-${id}`, provider: input.provider, projectPath: input.projectPath };
    onApp?.(id);
    return { appSessionId: id, status: 'ok' as const };
  }
}

describe('WorktreeSetupService & worktree.json', () => {
  it('validates config strictly and rejects path traversal / absolute paths', () => {
    expect(() => parseWorktreeConfig({ copyFiles: ['/etc/passwd'] }, 'repo')).toThrow(/relative path/);
    expect(() => parseWorktreeConfig({ copyFiles: ['../secret'] }, 'repo')).toThrow(/must not contain/);
    expect(() => parseWorktreeConfig({ symlinkPaths: ['a/../../b'] }, 'repo')).toThrow(/must not contain/);
    expect(() => parseWorktreeConfig({ unknownField: true }, 'repo')).toThrow(/unknown field/);
    expect(() => parseWorktreeConfig({ setupTimeoutSeconds: -1 }, 'repo')).toThrow(/positive number/);
    expect(parseWorktreeConfig({ copyFiles: ['.env.local'], setupTimeoutSeconds: 9999 }, 'repo').setupTimeoutSeconds).toBe(900);
  });

  it('copies files, symlinks paths, skips missing/existing entries, and blocks symlink escapes outside repo', async () => {
    const tmp = mkTmp('coagent-wt-setup-');
    const repo = path.join(tmp, 'repo');
    const wt = path.join(tmp, 'wt');
    const outside = path.join(tmp, 'outside.txt');
    fs.mkdirSync(path.join(repo, '.coagent'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'node_modules', 'pkg'), { recursive: true });
    fs.mkdirSync(wt, { recursive: true });
    initRepo(repo);
    fs.writeFileSync(outside, 'secret\n');
    fs.writeFileSync(path.join(repo, '.env.local'), 'KEY=1\n');
    fs.writeFileSync(path.join(repo, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
    fs.writeFileSync(path.join(wt, 'existing.env'), 'KEEP=1\n');
    fs.writeFileSync(path.join(repo, 'existing.env'), 'OVERWRITE=0\n');
    fs.writeFileSync(path.join(repo, '.coagent', 'worktree.json'), JSON.stringify({
      copyFiles: ['.env.local', 'missing.env', 'existing.env'],
      symlinkPaths: ['node_modules', 'missing_dir'],
    }));

    const store = new Store(path.join(tmp, 'coagent.db'));
    const svc = new WorktreeSetupService(store, Git, { dataDir: tmp });
    const res = await svc.provisionWorktree({ leadRepo: repo, worktreePath: wt, runId: 'r-1', agentId: 'coder-1', slotIndex: 2 });
    expect(res.copied).toEqual(['.env.local']);
    expect(res.symlinked).toEqual(['node_modules']);
    expect(res.warnings.length).toBe(3);
    expect(fs.readFileSync(path.join(wt, '.env.local'), 'utf8')).toBe('KEY=1\n');
    expect(fs.readFileSync(path.join(wt, 'existing.env'), 'utf8')).toBe('KEEP=1\n');
    expect(fs.lstatSync(path.join(wt, 'node_modules')).isSymbolicLink()).toBe(true);

    // Now test symlink escape: a symlink inside repo pointing to `outside`.
    fs.symlinkSync(outside, path.join(repo, 'escape.txt'));
    fs.writeFileSync(path.join(repo, '.coagent', 'worktree.json'), JSON.stringify({ copyFiles: ['escape.txt'] }));
    await expect(svc.provisionWorktree({ leadRepo: repo, worktreePath: wt, runId: 'r-1', agentId: 'coder-1', slotIndex: 2 }))
      .rejects.toThrow(/outside the lead repository/);
    store.close();
  });

  it('never executes untrusted setupCommand, executes once trusted with COAGENT_SLOT_INDEX, and re-prompts if command changes', async () => {
    const tmp = mkTmp('coagent-wt-trust-');
    const repo = path.join(tmp, 'repo');
    const wt = path.join(tmp, 'wt');
    fs.mkdirSync(path.join(repo, '.coagent'), { recursive: true });
    fs.mkdirSync(wt, { recursive: true });
    initRepo(repo);
    const cmd = 'echo "slot=$COAGENT_SLOT_INDEX agent=$COAGENT_AGENT_ID" > .setup-ran';
    fs.writeFileSync(path.join(repo, '.coagent', 'worktree.json'), JSON.stringify({ setupCommand: cmd }));

    const store = new Store(path.join(tmp, 'coagent.db'));
    const svc = new WorktreeSetupService(store, Git, { dataDir: tmp });

    const first = await svc.provisionWorktree({ leadRepo: repo, worktreePath: wt, runId: 'r-1', agentId: 'coder-1', slotIndex: 3 });
    expect(first.setupRan).toBe(false);
    expect(first.setupSkippedReason).toBe('untrusted');
    expect(fs.existsSync(path.join(wt, '.setup-ran'))).toBe(false);
    const prompts = svc.pendingTrustPrompts();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({ kind: 'setup', command: cmd, commandHash: hashCommand(cmd) });

    // Trust and re-run.
    svc.trustCommand(prompts[0].repoKey, 'setup', prompts[0].commandHash, cmd);
    expect(svc.pendingTrustPrompts()).toHaveLength(0);
    const second = await svc.provisionWorktree({ leadRepo: repo, worktreePath: wt, runId: 'r-1', agentId: 'coder-1', slotIndex: 3 });
    expect(second.setupRan).toBe(true);
    expect(fs.readFileSync(path.join(wt, '.setup-ran'), 'utf8').trim()).toBe('slot=3 agent=coder-1');

    // Change 1 char in command -> untrusted again!
    const cmd2 = `${cmd} `;
    fs.writeFileSync(path.join(repo, '.coagent', 'worktree.json'), JSON.stringify({ setupCommand: `${cmd} && echo hi` }));
    const third = await svc.provisionWorktree({ leadRepo: repo, worktreePath: wt, runId: 'r-1', agentId: 'coder-2', slotIndex: 4 });
    expect(third.setupRan).toBe(false);
    expect(third.setupSkippedReason).toBe('untrusted');
    expect(cmd2).not.toBe(cmd);
    store.close();
  });

  it('rolls back worktree cleanly via Broker/SpawnService when trusted setupCommand fails, and attaches verifyCommand to merge snapshot', async () => {
    const tmp = mkTmp('coagent-wt-broker-');
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repo, '.coagent'), { recursive: true });
    initRepo(repo);

    const store = new Store(path.join(tmp, 'coagent.db'));
    const cc = new MiniCloudCli();
    cc.sessions['lead-app'] = { appSessionId: 'lead-app', providerSessionId: 'lead-prov', provider: 'claude', projectPath: repo };
    const wtSetup = new WorktreeSetupService(store, Git, { dataDir: tmp });
    const broker = new Broker({ store, cloudcli: cc, git: Git, prompts: filePrompts(PROMPTS), worktreeSetup: wtSetup });
    const LEAD = { provider: 'claude' as const, providerSessionId: 'lead-prov', cwd: repo };

    // Start & approve a run.
    const planRes = await broker.handleTool({ tool: 'submit_plan', args: { plan: 'test worktree setup' }, caller: LEAD });
    expect(planRes.ok, planRes.text).toBe(true);
    const run = store.runs()[0];
    const planGate = store.gates(run.id)[0];
    await broker.decideGate(planGate.id, true, null);
    await broker.settle();

    // Configure a failing setupCommand and trust it -> spawn must fail and leave no orphan worktree!
    const failCmd = 'echo boom >&2 && exit 1';
    fs.writeFileSync(path.join(repo, '.coagent', 'worktree.json'), JSON.stringify({ setupCommand: failCmd }));
    const repoKey = await wtSetup.repoKey(repo);
    wtSetup.trustCommand(repoKey, 'setup', hashCommand(failCmd), failCmd);

    const failedSpawn = await broker.handleTool({ tool: 'spawn_agent', args: { role: 'coder', task: 'do work' }, caller: LEAD });
    expect(failedSpawn.ok).toBe(false);
    expect(failedSpawn.text).toMatch(/setupCommand.*exited with code 1/);
    const wtList = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: repo, encoding: 'utf8' });
    expect(wtList.match(/^worktree /gm)).toHaveLength(1); // only main repo remains!

    // Now configure a passing verifyCommand (untrusted first, then trusted, then verifyRequired failure).
    const passVerify = 'echo verify-ok';
    fs.writeFileSync(path.join(repo, '.coagent', 'worktree.json'), JSON.stringify({ verifyCommand: passVerify }));
    const okSpawn = await broker.handleTool({ tool: 'spawn_agent', args: { role: 'coder', task: 'do work' }, caller: LEAD });
    expect(okSpawn.ok, okSpawn.text).toBe(true);
    await broker.settle();
    const coder = store.agents(run.id).find((a) => a.role === 'coder')!;
    fs.writeFileSync(path.join(coder.worktreePath!, 'a.txt'), 'change\n');

    // Untrusted verifyCommand: merge gate opens with skippedReason='untrusted' and pendingTrust is recorded.
    const untrustedMerge = await broker.handleTool({
      tool: 'request_merge', args: { worker: coder.id, skip_review: true, reason: 'test' }, caller: LEAD,
    });
    expect(untrustedMerge.ok, untrustedMerge.text).toBe(true);
    expect(untrustedMerge.gate?.snapshot?.verification).toMatchObject({ passed: false, skippedReason: 'untrusted' });
    expect(broker.state('lead-app', run.id).pendingTrust?.some((p) => p.kind === 'verify')).toBe(true);

    // Reject gate, trust verifyCommand, re-request merge -> verification passes!
    await broker.decideGate(untrustedMerge.gate!.id, false, 'retry after trust');
    await broker.settle();
    broker.trustCommand(repoKey, 'verify', hashCommand(passVerify), passVerify);
    const trustedMerge = await broker.handleTool({
      tool: 'request_merge', args: { worker: coder.id, skip_review: true, reason: 'test' }, caller: LEAD,
    });
    expect(trustedMerge.ok, trustedMerge.text).toBe(true);
    expect(trustedMerge.gate?.snapshot?.verification).toMatchObject({ passed: true, exitCode: 0, output: 'verify-ok' });

    // Reject gate, switch to failing verifyCommand with verifyRequired: true -> blocks gate and messages worker!
    await broker.decideGate(trustedMerge.gate!.id, false, 'try failing verify');
    await broker.settle();
    const failVerify = 'echo test-failed >&2 && exit 2';
    fs.writeFileSync(path.join(repo, '.coagent', 'worktree.json'), JSON.stringify({ verifyCommand: failVerify, verifyRequired: true }));
    broker.trustCommand(repoKey, 'verify', hashCommand(failVerify), failVerify);
    const blockedMerge = await broker.handleTool({
      tool: 'request_merge', args: { worker: coder.id, skip_review: true, reason: 'test' }, caller: LEAD,
    });
    expect(blockedMerge.ok).toBe(false);
    expect(blockedMerge.text).toMatch(/verifyCommand failed.*sent back to/);
    await broker.settle();
    const msgsToCoder = store.messages(run.id).filter((m) => m.to === coder.id && m.body.includes('Pre-merge verification failed'));
    expect(msgsToCoder.length).toBeGreaterThan(0);

    // Also test requestGateChanges (Wave 1C): open a merge gate and send inline comments straight to worker as rework!
    fs.writeFileSync(path.join(repo, '.coagent', 'worktree.json'), JSON.stringify({ verifyCommand: passVerify, verifyRequired: false }));
    const openAgain = await broker.handleTool({
      tool: 'request_merge', args: { worker: coder.id, skip_review: true, reason: 'test' }, caller: LEAD,
    });
    expect(openAgain.ok, openAgain.text).toBe(true);
    const reqRes = await broker.requestGateChanges(openAgain.gate!.id, [
      { file: 'a.txt', line: 1, comment: 'Add trailing note' },
    ], 'Please polish');
    expect(reqRes.gate.status).toBe('rejected');
    expect(reqRes.findingsCount).toBe(1);
    const humanReview = store.latestReview(run.id, coder.id)!;
    expect(humanReview).toMatchObject({ reviewerAgent: null, status: 'blocked', verdict: 'block' });
    expect(humanReview.findings).toEqual([{ severity: 'major', file: 'a.txt', line: 1, problem: 'Add trailing note', fix: 'Add trailing note' }]);
    const reworkMsgs = store.messages(run.id).filter((m) => m.to === coder.id && m.body.includes('Add trailing note'));
    expect(reworkMsgs.length).toBe(1);
    await broker.settle();
    store.close();
  });
});

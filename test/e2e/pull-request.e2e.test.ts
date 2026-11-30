import { execFile as execFileCb } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, test } from 'vitest';
import { PullRequestService, type CommandRunner } from '../../src/broker/pull-request.js';

const execFile = promisify(execFileCb);
const roots: string[] = [];
const git = async (cwd: string, ...args: string[]) => (await execFile('git', args, { cwd })).stdout.trim();

class FakeGhRunner implements CommandRunner {
  body = '';
  constructor(private sha: string) { }
  async run(file: string, args: string[], cwd: string) {
    if (file === 'git') { const r = await execFile(file, args, { cwd }); return { stdout: r.stdout.trim(), stderr: r.stderr.trim() }; }
    if (args[0] === 'auth') return { stdout: 'authenticated', stderr: '' };
    if (args[1] === 'list') return { stdout: '[]', stderr: '' };
    if (args[1] === 'create') { this.body = args[args.indexOf('--body') + 1]; return { stdout: 'https://example.test/acme/repo/pull/42', stderr: '' }; }
    return { stdout: JSON.stringify({ number: 42, url: 'https://example.test/acme/repo/pull/42', state: 'OPEN',
      mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', statusCheckRollup: [{ name: 'test', conclusion: 'SUCCESS' }],
      headRefOid: this.sha, baseRefName: 'main' }), stderr: '' };
  }
}

afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe('pull request strategy with a bare remote', () => {
  test('publishes the reviewed commit through fake gh and records PR metadata', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-pr-e2e-')); roots.push(root);
    const remote = path.join(root, 'remote.git'); const repo = path.join(root, 'repo');
    await execFile('git', ['init', '--bare', remote]);
    fs.mkdirSync(repo); await git(repo, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
    await git(repo, 'add', '.'); await git(repo, '-c', 'user.name=e2e', '-c', 'user.email=e2e@localhost', 'commit', '-q', '-m', 'base');
    await git(repo, 'remote', 'add', 'origin', remote); await git(repo, 'push', '-u', 'origin', 'main');
    await git(repo, 'checkout', '-q', '-b', 'coagent/r-1/coder-1');
    fs.writeFileSync(path.join(repo, 'feature.txt'), 'reviewed\n');
    await git(repo, 'add', '.'); await git(repo, '-c', 'user.name=e2e', '-c', 'user.email=e2e@localhost', 'commit', '-q', '-m', 'feature');
    const reviewed = await git(repo, 'rev-parse', 'HEAD'); await git(repo, 'checkout', '-q', 'main');

    const runner = new FakeGhRunner(reviewed);
    const pr = await new PullRequestService(runner).publish({ cwd: repo, branch: 'coagent/r-1/coder-1', headSha: reviewed,
      mergeBase: await git(repo, 'merge-base', 'main', reviewed), title: 'feature',
      body: 'summary\n\nReview round 1: pass\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)', workerId: 'coder-1' });
    expect(await git(repo, '--git-dir', remote, 'rev-parse', 'refs/heads/coagent/r-1/coder-1')).toBe(reviewed);
    expect(pr).toMatchObject({ number: 42, headSha: reviewed, base: 'main', remote: 'origin' });
    expect(runner.body.endsWith('🤖 Generated with [Claude Code](https://claude.com/claude-code)')).toBe(true);
  });
});

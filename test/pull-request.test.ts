import { describe, expect, it } from 'vitest';
import { PullRequestService, type CommandRunner } from '../src/broker/pull-request.js';

class FakeRunner implements CommandRunner {
  calls: { file: string; args: string[] }[] = [];
  remotes = 'origin';
  existing: unknown[] = [];
  fail?: string;
  async run(file: string, args: string[]) {
    this.calls.push({ file, args });
    if (this.fail === `${file}:${args.slice(0, 2).join(' ')}`) throw Object.assign(new Error('fixture failure'), { code: file === 'gh' ? 'ENOENT' : undefined });
    if (file === 'git' && args[0] === 'remote') return { stdout: this.remotes, stderr: '' };
    if (file === 'git' && args[0] === 'branch') return { stdout: 'main', stderr: '' };
    if (file === 'git' && args[0] === 'push') return { stdout: '', stderr: '' };
    if (args[0] === 'auth') return { stdout: 'ok', stderr: '' };
    if (args[0] === 'pr' && args[1] === 'list') return { stdout: JSON.stringify(this.existing), stderr: '' };
    if (args[0] === 'pr' && args[1] === 'create') return { stdout: 'https://github.test/o/r/pull/7', stderr: '' };
    return { stdout: JSON.stringify({ number: 7, url: 'https://github.test/o/r/pull/7', state: 'OPEN', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', statusCheckRollup: [], headRefOid: 'abc', baseRefName: 'main' }), stderr: '' };
  }
}

const input = { cwd: '/repo', branch: 'coagent/r/coder', headSha: 'abc', title: 'change', body: 'body', workerId: 'coder' };

describe('PullRequestService', () => {
  it('pushes the exact reviewed SHA and creates a PR', async () => {
    const runner = new FakeRunner();
    const pr = await new PullRequestService(runner, () => new Date('2026-01-01T00:00:00Z')).publish(input);
    expect(runner.calls).toContainEqual({ file: 'git', args: ['push', 'origin', 'abc:refs/heads/coagent/r/coder'] });
    expect(pr).toMatchObject({ number: 7, headSha: 'abc', base: 'main', remote: 'origin' });
  });

  it('reuses an existing PR for the branch', async () => {
    const runner = new FakeRunner();
    runner.existing = [{ number: 9, url: 'https://github.test/pull/9', state: 'OPEN', headRefOid: 'abc', baseRefName: 'main' }];
    expect((await new PullRequestService(runner).publish(input)).number).toBe(9);
    expect(runner.calls.some((c) => c.args[1] === 'create')).toBe(false);
  });

  it('reports no remote, missing gh, and rejected pushes clearly', async () => {
    const noRemote = new FakeRunner(); noRemote.remotes = '';
    await expect(new PullRequestService(noRemote).publish(input)).rejects.toThrow(/no git remote/);
    const noGh = new FakeRunner(); noGh.fail = 'gh:auth status';
    await expect(new PullRequestService(noGh).publish(input)).rejects.toThrow(/gh is not installed/);
    const rejected = new FakeRunner(); rejected.fail = 'git:push origin';
    await expect(new PullRequestService(rejected).publish(input)).rejects.toThrow(/push to origin was rejected/);
  });
});

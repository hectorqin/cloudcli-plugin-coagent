import { describe, expect, it } from 'vitest';
import { PullRequestService, type CommandRunner } from '../src/broker/pull-request.js';

class FakeRunner implements CommandRunner {
  calls: { file: string; args: string[] }[] = [];
  remotes = 'origin';
  existing: unknown[] = [];
  viewHeads: string[] = [];
  viewState = 'OPEN';
  fail?: string;
  async run(file: string, args: string[]) {
    this.calls.push({ file, args });
    if (this.fail === `${file}:${args.slice(0, 2).join(' ')}`) throw Object.assign(new Error('fixture failure'), { code: file === 'gh' ? 'ENOENT' : undefined });
    if (file === 'git' && args[0] === 'remote') return { stdout: this.remotes, stderr: '' };
    if (file === 'git' && args[0] === 'branch') return { stdout: 'main', stderr: '' };
    if (file === 'git' && args[0] === 'push') return { stdout: '', stderr: '' };
    if (file === 'git') return { stdout: '', stderr: '' };
    if (args[0] === 'auth') return { stdout: 'ok', stderr: '' };
    if (args[0] === 'pr' && args[1] === 'list') return { stdout: JSON.stringify(this.existing), stderr: '' };
    if (args[0] === 'pr' && args[1] === 'create') return { stdout: 'https://github.test/o/r/pull/7', stderr: '' };
    if (args[0] === 'pr' && args[1] === 'edit') return { stdout: '', stderr: '' };
    const target = args[2] ?? '';
    const number = target.endsWith('/9') ? 9 : 7;
    return { stdout: JSON.stringify({ number, url: target.startsWith('https://') ? target : `https://github.test/o/r/pull/${number}`, state: this.viewState, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', statusCheckRollup: [], headRefOid: this.viewHeads.shift() ?? 'abc', baseRefName: 'main' }), stderr: '' };
  }
}

const input = { cwd: '/repo', branch: 'coagent/r/coder', headSha: 'abc', mergeBase: 'base', title: 'change', body: 'body', workerId: 'coder' };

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

  it('updates the recorded open PR with a non-force fast-forward push', async () => {
    const runner = new FakeRunner();
    runner.viewHeads = ['abc', 'def'];
    const existing = { workerId: 'coder', remote: 'origin', url: 'https://github.test/o/r/pull/9', number: 9,
      headSha: 'abc', base: 'main', state: 'OPEN', mergeable: null, mergeStateStatus: null, checks: [], checkedAt: null };
    const pr = await new PullRequestService(runner).publish({ ...input, headSha: 'def', existing });
    expect(pr).toMatchObject({ number: 9, url: existing.url, headSha: 'def' });
    expect(runner.calls).toContainEqual({ file: 'git', args: ['merge-base', '--is-ancestor', 'abc', 'def'] });
    expect(runner.calls).toContainEqual({ file: 'git', args: ['push', 'origin', 'def:refs/heads/coagent/r/coder'] });
    expect(runner.calls.some((c) => c.file === 'git' && c.args.includes('--force'))).toBe(false);
    expect(runner.calls.some((c) => c.file === 'gh' && ['list', 'create'].includes(c.args[1]))).toBe(false);
    expect(runner.calls).toContainEqual({ file: 'gh', args: ['pr', 'edit', existing.url, '--title', 'change', '--body', 'body'] });
  });

  it('refuses to update an open PR when the reviewed head is not a fast-forward', async () => {
    const runner = new FakeRunner();
    const original = runner.run.bind(runner);
    runner.run = async (file, args) => {
      if (file === 'git' && args.join(' ') === 'merge-base --is-ancestor abc def') throw new Error('not ancestor');
      return original(file, args);
    };
    const existing = { workerId: 'coder', remote: 'origin', url: 'https://github.test/o/r/pull/9', number: 9,
      headSha: 'abc', base: 'main', state: 'OPEN', mergeable: null, mergeStateStatus: null, checks: [], checkedAt: null };
    await expect(new PullRequestService(runner).publish({ ...input, headSha: 'def', existing }))
      .rejects.toThrow(/does not fast-forward from recorded head abc/);
    expect(runner.calls.some((c) => c.file === 'git' && c.args[0] === 'push')).toBe(false);
  });

  it('resumes an update when the reviewed head was already pushed but not recorded', async () => {
    const runner = new FakeRunner();
    runner.viewHeads = ['def', 'def'];
    const existing = { workerId: 'coder', remote: 'origin', url: 'https://github.test/o/r/pull/9', number: 9,
      headSha: 'abc', base: 'main', state: 'OPEN', mergeable: null, mergeStateStatus: null, checks: [], checkedAt: null };
    const pr = await new PullRequestService(runner).publish({ ...input, headSha: 'def', existing });
    expect(pr).toMatchObject({ number: 9, headSha: 'def', state: 'OPEN' });
    expect(runner.calls.some((c) => c.file === 'git' && c.args[0] === 'push')).toBe(false);
    expect(runner.calls).not.toContainEqual({ file: 'git', args: ['merge-base', '--is-ancestor', 'abc', 'def'] });
    expect(runner.calls.some((c) => c.file === 'gh' && c.args[1] === 'edit')).toBe(true);
  });

  it('refuses an update when the remote head is neither recorded nor reviewed', async () => {
    const runner = new FakeRunner();
    runner.viewHeads = ['unexpected'];
    const existing = { workerId: 'coder', remote: 'origin', url: 'https://github.test/o/r/pull/9', number: 9,
      headSha: 'abc', base: 'main', state: 'OPEN', mergeable: null, mergeStateStatus: null, checks: [], checkedAt: null };
    await expect(new PullRequestService(runner).publish({ ...input, headSha: 'def', existing }))
      .rejects.toThrow(/remote head unexpected differs from recorded head abc and reviewed head def.*changed outside coagent.*reset it to the recorded or reviewed head, or delete the remote branch/);
    expect(runner.calls.some((c) => c.file === 'git' && c.args[0] === 'push')).toBe(false);
  });

  it('refuses to republish a recorded PR that was merged remotely', async () => {
    const runner = new FakeRunner();
    const original = runner.run.bind(runner);
    let viewedRecorded = false;
    runner.run = async (file, args) => {
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'view' && !viewedRecorded) {
        viewedRecorded = true;
        runner.calls.push({ file, args });
        return { stdout: JSON.stringify({ number: 9, url: args[2], state: 'MERGED', headRefOid: 'abc', baseRefName: 'main' }), stderr: '' };
      }
      return original(file, args);
    };
    const existing = { workerId: 'coder', remote: 'origin', url: 'https://github.test/o/r/pull/9', number: 9,
      headSha: 'abc', base: 'main', state: 'OPEN', mergeable: null, mergeStateStatus: null, checks: [], checkedAt: null };
    await expect(new PullRequestService(runner).publish({ ...input, headSha: 'def', existing }))
      .rejects.toThrow(/was merged at abc; call pr_status to record the merge, then request_merge again for reviewed head def/);
    expect(runner.calls.some((c) => c.file === 'git' && c.args[0] === 'push')).toBe(false);
    expect(runner.calls.some((c) => c.file === 'gh' && c.args[1] === 'create')).toBe(false);
  });

  it('creates a new PR when a recorded open PR was closed remotely before publication', async () => {
    const runner = new FakeRunner();
    runner.viewHeads = ['def'];
    const original = runner.run.bind(runner);
    let viewedRecorded = false;
    runner.run = async (file, args) => {
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'view' && !viewedRecorded) {
        viewedRecorded = true;
        runner.calls.push({ file, args });
        return { stdout: JSON.stringify({ number: 9, url: args[2], state: 'CLOSED', headRefOid: 'abc', baseRefName: 'main' }), stderr: '' };
      }
      return original(file, args);
    };
    const existing = { workerId: 'coder', remote: 'origin', url: 'https://github.test/o/r/pull/9', number: 9,
      headSha: 'abc', base: 'main', state: 'OPEN', mergeable: null, mergeStateStatus: null, checks: [], checkedAt: null };
    const pr = await new PullRequestService(runner).publish({ ...input, headSha: 'def', existing });
    expect(pr).toMatchObject({ number: 7, headSha: 'def', state: 'OPEN' });
    expect(runner.calls.some((c) => c.file === 'gh' && c.args[1] === 'create')).toBe(true);
    expect(runner.calls.some((c) => c.file === 'gh' && c.args[1] === 'edit')).toBe(false);
  });

  it('does not reuse a closed PR and waits for the pushed head to become visible', async () => {
    const runner = new FakeRunner();
    runner.existing = [{ number: 8, url: 'https://github.test/pull/8', state: 'CLOSED', headRefOid: 'old', baseRefName: 'main' }];
    runner.viewHeads = ['old', 'old', 'abc'];
    const pr = await new PullRequestService(runner, () => new Date(), async () => undefined).publish(input);
    expect(pr.number).toBe(7);
    expect(runner.calls.some((c) => c.args[1] === 'create')).toBe(true);
    expect(runner.calls.filter((c) => c.args[1] === 'view')).toHaveLength(3);
    expect(runner.calls.find((c) => c.args[1] === 'list')?.args).toContain('open');
  });

  it('reports no remote, missing gh, and rejected pushes clearly', async () => {
    const noRemote = new FakeRunner(); noRemote.remotes = '';
    await expect(new PullRequestService(noRemote).publish(input)).rejects.toThrow(/no git remote/);
    const noGh = new FakeRunner(); noGh.fail = 'gh:auth status';
    await expect(new PullRequestService(noGh).publish(input)).rejects.toThrow(/gh is not installed/);
    const rejected = new FakeRunner(); rejected.fail = 'git:push origin';
    await expect(new PullRequestService(rejected).publish(input)).rejects.toThrow(/push to origin was rejected/);
    const unpushedBase = new FakeRunner(); unpushedBase.fail = 'git:merge-base --is-ancestor';
    await expect(new PullRequestService(unpushedBase).publish(input)).rejects.toThrow(/push the lead branch first/);
  });

  it('rechecks database ownership immediately before push and PR creation', async () => {
    const beforePush = new FakeRunner();
    await expect(new PullRequestService(beforePush).publish({ ...input, assertOwner: () => { throw new Error('lease lost'); } }))
      .rejects.toThrow(/lease lost/);
    expect(beforePush.calls.some((call) => call.file === 'git' && call.args[0] === 'push')).toBe(false);

    const beforeCreate = new FakeRunner();
    let checks = 0;
    await expect(new PullRequestService(beforeCreate).publish({ ...input, assertOwner: () => {
      if (++checks === 2) throw new Error('lease lost before create');
    } })).rejects.toThrow(/lease lost before create/);
    expect(beforeCreate.calls.some((call) => call.file === 'git' && call.args[0] === 'push')).toBe(true);
    expect(beforeCreate.calls.some((call) => call.file === 'gh' && call.args[1] === 'create')).toBe(false);
  });

  it('refuses a status result whose PR head moved away from the reviewed commit', async () => {
    const runner = new FakeRunner(); runner.viewHeads = ['different'];
    await expect(new PullRequestService(runner).status('/repo', { workerId: 'coder', remote: 'origin',
      url: 'https://github.test/o/r/pull/7', number: 7, headSha: 'abc', base: 'main', state: 'OPEN',
      mergeable: null, mergeStateStatus: null, checks: [], checkedAt: null })).rejects.toThrow(/differs from reviewed commit/);
  });

  it.each(['MERGED', 'CLOSED'])('records terminal %s state despite remote head drift', async (state) => {
    const runner = new FakeRunner();
    runner.viewState = state;
    runner.viewHeads = ['external'];
    const pr = await new PullRequestService(runner).status('/repo', { workerId: 'coder', remote: 'origin',
      url: 'https://github.test/o/r/pull/7', number: 7, headSha: 'abc', base: 'main', state: 'OPEN',
      mergeable: null, mergeStateStatus: null, checks: [], checkedAt: null });
    expect(pr).toMatchObject({ state, headSha: 'abc', observedHeadSha: 'external' });
  });

  it('preserves existing observedHeadSha (or stays null) when gh omits headRefOid', async () => {
    const runner = new FakeRunner();
    const original = runner.run.bind(runner);
    runner.run = async (file, args) => {
      if (file === 'gh' && args[0] === 'pr' && args[1] === 'view') {
        return { stdout: JSON.stringify({ number: 7, url: args[2], state: 'MERGED', mergeable: 'UNKNOWN', statusCheckRollup: [], baseRefName: 'main' }), stderr: '' };
      }
      return original(file, args);
    };
    const unknown = await new PullRequestService(runner).status('/repo', { workerId: 'coder', remote: 'origin',
      url: 'https://github.test/o/r/pull/7', number: 7, headSha: 'abc', base: 'main', state: 'OPEN',
      mergeable: null, mergeStateStatus: null, checks: [], checkedAt: null });
    expect(unknown.observedHeadSha).toBeNull();
    const drifted = await new PullRequestService(runner).status('/repo', { workerId: 'coder', remote: 'origin',
      url: 'https://github.test/o/r/pull/7', number: 7, headSha: 'abc', observedHeadSha: 'external-drift', base: 'main', state: 'OPEN',
      mergeable: null, mergeStateStatus: null, checks: [], checkedAt: null });
    expect(drifted.observedHeadSha).toBe('external-drift');
  });
});

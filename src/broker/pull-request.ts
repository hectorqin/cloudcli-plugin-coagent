import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { PullRequestDTO } from '../shared/protocol.js';

const exec = promisify(execFile);

export interface CommandResult { stdout: string; stderr: string; }
export interface CommandRunner {
  run(file: string, args: string[], cwd: string): Promise<CommandResult>;
}

export const commandRunner: CommandRunner = {
  async run(file, args, cwd) {
    const result = await exec(file, args, { cwd, maxBuffer: 16 * 1024 * 1024 });
    return { stdout: result.stdout.trim(), stderr: result.stderr.trim() };
  },
};

type GhView = {
  number: number; url: string; state?: string; mergeable?: string; mergeStateStatus?: string;
  statusCheckRollup?: unknown[]; headRefOid?: string; baseRefName?: string;
};

const firstLine = (error: unknown) => (error as Error).message.split('\n')[0];

export class PullRequestService {
  constructor(private runner: CommandRunner = commandRunner, private now: () => Date = () => new Date(),
    private delay: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms))) { }

  private async git(cwd: string, ...args: string[]) { return (await this.runner.run('git', args, cwd)).stdout.trim(); }
  private async gh(cwd: string, ...args: string[]) { return (await this.runner.run('gh', args, cwd)).stdout.trim(); }

  async publish(input: { cwd: string; branch: string; headSha: string; mergeBase: string; title: string; body: string;
    workerId: string; existing?: PullRequestDTO | null; assertOwner?: () => void }): Promise<PullRequestDTO> {
    let existing = input.existing ?? null;
    const remotes = (await this.git(input.cwd, 'remote')).split('\n').map((x) => x.trim()).filter(Boolean);
    if (!remotes.length) throw new Error('cannot publish PR: the lead repository has no git remote');
    const remote = existing?.remote ?? (remotes.includes('origin') ? 'origin' : remotes[0]);
    if (existing && !remotes.includes(remote)) {
      throw new Error(`cannot update PR #${existing.number}: recorded remote ${remote} no longer exists`);
    }
    const base = await this.git(input.cwd, 'branch', '--show-current');
    if (!base) throw new Error('cannot publish PR: the lead is not on a named base branch');
    try { await this.gh(input.cwd, 'auth', 'status'); }
    catch (e) {
      const missing = (e as NodeJS.ErrnoException).code === 'ENOENT';
      throw new Error(missing ? 'cannot publish PR: gh is not installed' : `cannot publish PR: gh is not authenticated (${firstLine(e)})`);
    }
    let alreadyPushed = false;
    if (existing) {
      const number = existing.number;
      const recorded = await this.view(input.cwd, existing.url)
        .catch((e) => { throw new Error(`cannot update PR #${number}: gh pr view failed (${firstLine(e)})`); });
      const state = recorded.state?.toUpperCase();
      if (state === 'CLOSED') existing = null;
      else if (state === 'MERGED') {
        throw new Error(`cannot update PR #${existing.number}: it was merged at ${recorded.headRefOid ?? existing.headSha}; call pr_status to record the merge, then request_merge again for reviewed head ${input.headSha}`);
      }
      else if (state !== 'OPEN') throw new Error(`cannot update PR #${existing.number}: remote state is ${state ?? 'unknown'}; call pr_status first`);
      else if (recorded.headRefOid === input.headSha) alreadyPushed = true;
      else if (recorded.headRefOid && recorded.headRefOid !== existing.headSha) {
        throw new Error(`cannot update PR #${existing.number}: remote head ${recorded.headRefOid} differs from recorded head ${existing.headSha} and reviewed head ${input.headSha}; the PR branch was changed outside coagent, so reset it to the recorded or reviewed head, or delete the remote branch, then retry`);
      }
    }
    try {
      await this.git(input.cwd, 'fetch', '--quiet', remote, `+refs/heads/${base}:refs/remotes/${remote}/${base}`);
      await this.git(input.cwd, 'merge-base', '--is-ancestor', input.mergeBase, `refs/remotes/${remote}/${base}`);
    } catch {
      throw new Error(`cannot publish PR: the remote ${remote}/${base} does not contain the reviewed base ${input.mergeBase}; push the lead branch first`);
    }
    if (existing && existing.base !== base) {
      throw new Error(`cannot update PR #${existing.number}: it targets ${existing.base}, not reviewed base branch ${base}`);
    }
    if (existing && !alreadyPushed) {
      try { await this.git(input.cwd, 'merge-base', '--is-ancestor', existing.headSha, input.headSha); }
      catch { throw new Error(`cannot update PR #${existing.number}: reviewed commit ${input.headSha} does not fast-forward from recorded head ${existing.headSha}`); }
    }
    if (!alreadyPushed) {
      input.assertOwner?.();
      try { await this.git(input.cwd, 'push', remote, `${input.headSha}:refs/heads/${input.branch}`); }
      catch (e) { throw new Error(`cannot publish PR: push to ${remote} was rejected (${firstLine(e)}); if the remote branch still holds an earlier PR head, delete it or publish from a fresh branch`); }
    }

    if (existing) {
      input.assertOwner?.();
      try { await this.gh(input.cwd, 'pr', 'edit', existing.url, '--title', input.title, '--body', input.body); }
      catch (e) { throw new Error(`cannot update PR #${existing.number}: gh pr edit failed (${firstLine(e)})`); }
    }

    let view = existing ? { number: existing.number, url: existing.url } : await this.findExisting(input.cwd, input.branch, base);
    if (!view) {
      let url: string;
      input.assertOwner?.();
      try {
        url = await this.gh(input.cwd, 'pr', 'create', '--base', base, '--head', input.branch, '--title', input.title, '--body', input.body);
        view = { number: 0, url: url.trim() };
      } catch (e) {
        // Another publisher may have won between list and create. Reuse only a matching open PR; otherwise surface
        // the original error and leave the database untouched.
        view = await this.findExisting(input.cwd, input.branch, base).catch(() => null);
        if (!view) throw new Error(`cannot publish PR: gh pr create failed (${firstLine(e)})`);
      }
    }
    view = await this.viewAtHead(input.cwd, view.url, input.headSha);
    return this.dto(input.workerId, remote, input.headSha, base, view);
  }

  async status(cwd: string, pr: PullRequestDTO): Promise<PullRequestDTO> {
    try {
      const view = await this.view(cwd, pr.url);
      const state = view.state?.toUpperCase();
      const terminal = state === 'MERGED' || state === 'CLOSED';
      if (view.headRefOid && view.headRefOid !== pr.headSha && !terminal) {
        throw new Error(`PR head ${view.headRefOid} differs from reviewed commit ${pr.headSha}`);
      }
      return { ...this.dto(pr.workerId, pr.remote, pr.headSha, pr.base, view), headSha: pr.headSha,
        // Preserve any previously recorded drift when `gh pr view` omits `headRefOid`.
        observedHeadSha: view.headRefOid ?? pr.observedHeadSha ?? null };
    }
    catch (e) { throw new Error(`cannot refresh PR status: ${firstLine(e)}`); }
  }

  private async findExisting(cwd: string, branch: string, base: string): Promise<GhView | null> {
    const raw = await this.gh(cwd, 'pr', 'list', '--head', branch, '--state', 'open', '--json', 'number,url,state,mergeable,mergeStateStatus,statusCheckRollup,headRefOid,baseRefName');
    const rows = JSON.parse(raw || '[]') as GhView[];
    return rows.find((row) => row.state?.toUpperCase() === 'OPEN' && row.baseRefName === base) ?? null;
  }

  private async viewAtHead(cwd: string, url: string, headSha: string): Promise<GhView> {
    let last: GhView | null = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      last = await this.view(cwd, url);
      if (last.headRefOid === headSha) return last;
      if (attempt < 2) await this.delay(200);
    }
    throw new Error(`cannot publish PR: branch was pushed and PR ${url} may exist, but its visible head ${last?.headRefOid ?? 'is unknown'} does not yet match reviewed commit ${headSha}; refresh and retry`);
  }

  private async view(cwd: string, target: string): Promise<GhView> {
    const raw = await this.gh(cwd, 'pr', 'view', target, '--json', 'number,url,state,mergeable,mergeStateStatus,statusCheckRollup,headRefOid,baseRefName');
    return JSON.parse(raw) as GhView;
  }

  private dto(workerId: string, remote: string, headSha: string, base: string, view: GhView): PullRequestDTO {
    return { workerId, remote, url: view.url, number: view.number, headSha: view.headRefOid ?? headSha,
      base: view.baseRefName ?? base, state: view.state ?? null, mergeable: view.mergeable ?? null,
      mergeStateStatus: view.mergeStateStatus ?? null, checks: view.statusCheckRollup ?? [], checkedAt: this.now().toISOString(),
      observedHeadSha: view.headRefOid ?? null };
  }
}

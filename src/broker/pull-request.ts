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
  constructor(private runner: CommandRunner = commandRunner, private now: () => Date = () => new Date()) { }

  private async git(cwd: string, ...args: string[]) { return (await this.runner.run('git', args, cwd)).stdout.trim(); }
  private async gh(cwd: string, ...args: string[]) { return (await this.runner.run('gh', args, cwd)).stdout.trim(); }

  async publish(input: { cwd: string; branch: string; headSha: string; title: string; body: string; workerId: string }): Promise<PullRequestDTO> {
    const remotes = (await this.git(input.cwd, 'remote')).split('\n').map((x) => x.trim()).filter(Boolean);
    if (!remotes.length) throw new Error('cannot publish PR: the lead repository has no git remote');
    const remote = remotes.includes('origin') ? 'origin' : remotes[0];
    const base = await this.git(input.cwd, 'branch', '--show-current');
    if (!base) throw new Error('cannot publish PR: the lead is not on a named base branch');
    try { await this.gh(input.cwd, 'auth', 'status'); }
    catch (e) {
      const missing = (e as NodeJS.ErrnoException).code === 'ENOENT';
      throw new Error(missing ? 'cannot publish PR: gh is not installed' : `cannot publish PR: gh is not authenticated (${firstLine(e)})`);
    }
    try { await this.git(input.cwd, 'push', remote, `${input.headSha}:refs/heads/${input.branch}`); }
    catch (e) { throw new Error(`cannot publish PR: push to ${remote} was rejected (${firstLine(e)})`); }

    let view = await this.findExisting(input.cwd, input.branch);
    if (!view) {
      let url: string;
      try { url = await this.gh(input.cwd, 'pr', 'create', '--base', base, '--head', input.branch, '--title', input.title, '--body', input.body); }
      catch (e) { throw new Error(`cannot publish PR: gh pr create failed (${firstLine(e)})`); }
      view = await this.view(input.cwd, url.trim());
    }
    return this.dto(input.workerId, remote, input.headSha, base, view);
  }

  async status(cwd: string, pr: PullRequestDTO): Promise<PullRequestDTO> {
    try { return { ...this.dto(pr.workerId, pr.remote, pr.headSha, pr.base, await this.view(cwd, pr.url)), headSha: pr.headSha }; }
    catch (e) { throw new Error(`cannot refresh PR status: ${firstLine(e)}`); }
  }

  private async findExisting(cwd: string, branch: string): Promise<GhView | null> {
    const raw = await this.gh(cwd, 'pr', 'list', '--head', branch, '--state', 'all', '--json', 'number,url,state,mergeable,mergeStateStatus,statusCheckRollup,headRefOid,baseRefName');
    const rows = JSON.parse(raw || '[]') as GhView[];
    return rows[0] ?? null;
  }

  private async view(cwd: string, target: string): Promise<GhView> {
    const raw = await this.gh(cwd, 'pr', 'view', target, '--json', 'number,url,state,mergeable,mergeStateStatus,statusCheckRollup,headRefOid,baseRefName');
    return JSON.parse(raw) as GhView;
  }

  private dto(workerId: string, remote: string, headSha: string, base: string, view: GhView): PullRequestDTO {
    return { workerId, remote, url: view.url, number: view.number, headSha: view.headRefOid ?? headSha,
      base: view.baseRefName ?? base, state: view.state ?? null, mergeable: view.mergeable ?? null,
      mergeStateStatus: view.mergeStateStatus ?? null, checks: view.statusCheckRollup ?? [], checkedAt: this.now().toISOString() };
  }
}

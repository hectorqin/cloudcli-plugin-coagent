import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PendingTrustPromptDTO, TrustedCommandKind, VerifyResultDTO } from '../shared/protocol.js';
import type { GitOps } from './git.js';
import { utf8Truncate } from './helpers.js';
import { DATA_DIR } from './paths.js';
import type { Store } from './store.js';

export const DEFAULT_COMMAND_TIMEOUT_S = 300;
export const MAX_COMMAND_TIMEOUT_S = 900;
export const MAX_COMMAND_OUTPUT_BYTES = 64 * 1024;

export interface WorktreeConfig {
  copyFiles: string[];
  symlinkPaths: string[];
  setupCommand: string | null;
  setupTimeoutSeconds: number;
  verifyCommand: string | null;
  verifyTimeoutSeconds: number;
  verifyRequired: boolean;
  source: 'repo' | 'user';
}

export interface ProvisionResult {
  copied: string[];
  symlinked: string[];
  warnings: string[];
  setupRan: boolean;
  setupSkippedReason?: 'untrusted';
  setupDurationMs?: number;
}

export interface CommandRunResult {
  exitCode: number | null;
  passed: boolean;
  timedOut: boolean;
  durationMs: number;
  output: string;
  truncated: boolean;
}

export type ShellRunner = (
  command: string,
  options: { cwd: string; env: Record<string, string | undefined>; timeoutMs: number; maxBytes: number },
) => Promise<CommandRunResult>;

export function hashCommand(command: string): string {
  return crypto.createHash('sha256').update(command, 'utf8').digest('hex');
}

function validateRelativePath(entry: unknown, field: string): string {
  if (typeof entry !== 'string' || !entry.trim()) {
    throw new Error(`Invalid worktree.json ${field}: path must be a non-empty string`);
  }
  const raw = entry.trim();
  if (raw.includes('\0')) throw new Error(`Invalid worktree.json ${field}: "${raw}" contains a NUL byte`);
  if (path.isAbsolute(raw) || raw.startsWith('/') || raw.startsWith('\\') || /^[A-Za-z]:/.test(raw)) {
    throw new Error(`Invalid worktree.json ${field}: "${raw}" must be a relative path`);
  }
  const segments = raw.split(/[\\/]+/).filter(Boolean);
  if (segments.length === 0) throw new Error(`Invalid worktree.json ${field}: "${raw}" must not be empty`);
  for (const seg of segments) {
    if (seg === '..' || seg === '.') {
      throw new Error(`Invalid worktree.json ${field}: "${raw}" must not contain "." or ".." segments`);
    }
  }
  return segments.join(path.sep);
}

function clampTimeout(raw: unknown, field: string): number {
  if (raw === undefined || raw === null) return DEFAULT_COMMAND_TIMEOUT_S;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    throw new Error(`Invalid worktree.json ${field}: must be a positive number of seconds`);
  }
  return Math.min(MAX_COMMAND_TIMEOUT_S, Math.max(1, Math.floor(raw)));
}

function parseStringList(raw: unknown, field: string): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error(`Invalid worktree.json ${field}: must be an array of relative paths`);
  return raw.map((item) => validateRelativePath(item, field));
}

function parseOptionalCommand(raw: unknown, field: string): string | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') throw new Error(`Invalid worktree.json ${field}: must be a string`);
  const trimmed = raw.trim();
  return trimmed.length ? trimmed : null;
}

export function parseWorktreeConfig(raw: unknown, source: 'repo' | 'user'): WorktreeConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid worktree.json: top-level value must be a JSON object');
  }
  const obj = raw as Record<string, unknown>;
  const allowed = new Set([
    'copyFiles', 'symlinkPaths', 'setupCommand', 'setupTimeoutSeconds',
    'verifyCommand', 'verifyTimeoutSeconds', 'verifyRequired',
  ]);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new Error(`Invalid worktree.json: unknown field "${key}"`);
  }
  if (obj.verifyRequired !== undefined && typeof obj.verifyRequired !== 'boolean') {
    throw new Error('Invalid worktree.json verifyRequired: must be a boolean');
  }
  return {
    copyFiles: parseStringList(obj.copyFiles, 'copyFiles'),
    symlinkPaths: parseStringList(obj.symlinkPaths, 'symlinkPaths'),
    setupCommand: parseOptionalCommand(obj.setupCommand, 'setupCommand'),
    setupTimeoutSeconds: clampTimeout(obj.setupTimeoutSeconds, 'setupTimeoutSeconds'),
    verifyCommand: parseOptionalCommand(obj.verifyCommand, 'verifyCommand'),
    verifyTimeoutSeconds: clampTimeout(obj.verifyTimeoutSeconds, 'verifyTimeoutSeconds'),
    verifyRequired: obj.verifyRequired === true,
    source,
  };
}

/** Loads `<leadRepo>/.coagent/worktree.json` with `<dataDir>/worktree.json` fallback. Returns null if neither exists. */
export function loadWorktreeConfig(leadRepo: string, dataDir = DATA_DIR): WorktreeConfig | null {
  const candidates: { file: string; source: 'repo' | 'user' }[] = [
    { file: path.join(leadRepo, '.coagent', 'worktree.json'), source: 'repo' },
    { file: path.join(dataDir, 'worktree.json'), source: 'user' },
  ];
  for (const { file, source } of candidates) {
    let text: string;
    try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new Error(`Cannot read ${file}: ${(e as Error).message}`);
    }
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch (e) {
      throw new Error(`Invalid JSON in ${file}: ${(e as Error).message}`);
    }
    return parseWorktreeConfig(parsed, source);
  }
  return null;
}

function isInside(rootReal: string, candidateReal: string): boolean {
  return candidateReal === rootReal || candidateReal.startsWith(`${rootReal}${path.sep}`);
}

function existsLstat(target: string): boolean {
  try { fs.lstatSync(target); return true; } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw e;
  }
}

/** Runs a shell command in its own process group so timeout kills every descendant process cleanly. */
export const defaultShellRunner: ShellRunner = (command, { cwd, env, timeoutMs, maxBytes }) => new Promise((resolve) => {
  const started = Date.now();
  const child = spawn(command, {
    cwd,
    env,
    shell: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const chunks: Buffer[] = [];
  let kept = 0;
  let truncated = false;
  let timedOut = false;
  let settled = false;

  const collect = (chunk: Buffer) => {
    if (kept < maxBytes) {
      const part = chunk.subarray(0, maxBytes - kept);
      chunks.push(part);
      kept += part.length;
      if (part.length < chunk.length) truncated = true;
    } else {
      truncated = true;
    }
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);

  const killGroup = () => {
    if (!child.pid) return;
    try {
      if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch {
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
    }
  };

  const timer = setTimeout(() => {
    timedOut = true;
    killGroup();
  }, timeoutMs);

  const finish = (code: number | null, extraError?: string) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const combined = extraError ? `${raw}${raw ? '\n' : ''}${extraError}` : raw;
    const trimmed = utf8Truncate(combined.trim(), maxBytes, '');
    resolve({
      exitCode: timedOut ? null : code,
      passed: !timedOut && code === 0,
      timedOut,
      durationMs: Math.max(0, Date.now() - started),
      output: trimmed,
      truncated: truncated || Buffer.byteLength(combined.trim(), 'utf8') > maxBytes,
    });
  };

  child.on('error', (err) => finish(null, err.message));
  child.on('close', (code) => finish(code));
});

export class WorktreeSetupService {
  private pending = new Map<string, PendingTrustPromptDTO>();

  constructor(
    private store: Store,
    private git: GitOps,
    private options: { dataDir?: string; runner?: ShellRunner; now?: () => number } = {},
  ) {}

  private key(repoKey: string, kind: TrustedCommandKind, commandHash: string): string {
    return `${repoKey}\0${kind}\0${commandHash}`;
  }

  private nowIso(): string {
    return new Date((this.options.now ?? Date.now)()).toISOString();
  }

  private runner(): ShellRunner {
    return this.options.runner ?? defaultShellRunner;
  }

  async repoKey(leadRepo: string): Promise<string> {
    const common = await this.git.commonDir?.(leadRepo).catch(() => null);
    if (common) {
      try { return fs.realpathSync(common); } catch { return path.resolve(common); }
    }
    try { return fs.realpathSync(leadRepo); } catch { return path.resolve(leadRepo); }
  }

  pendingTrustPrompts(): PendingTrustPromptDTO[] {
    // Drop any prompts that were subsequently trusted in SQLite.
    for (const [k, item] of this.pending) {
      if (this.store.isCommandTrusted(item.repoKey, item.kind, item.commandHash)) this.pending.delete(k);
    }
    return [...this.pending.values()];
  }

  recordUntrusted(prompt: Omit<PendingTrustPromptDTO, 'firstSeenAt'>): PendingTrustPromptDTO {
    const k = this.key(prompt.repoKey, prompt.kind, prompt.commandHash);
    const existing = this.pending.get(k);
    if (existing) return existing;
    const entry: PendingTrustPromptDTO = { ...prompt, firstSeenAt: this.nowIso() };
    this.pending.set(k, entry);
    return entry;
  }

  trustCommand(repoKey: string, kind: TrustedCommandKind, commandHash: string, command: string) {
    if (hashCommand(command) !== commandHash) {
      throw new Error('commandHash does not match command content');
    }
    this.store.trustCommand(repoKey, kind, commandHash, command);
    this.pending.delete(this.key(repoKey, kind, commandHash));
  }

  dismissTrustPrompt(repoKey: string, kind: TrustedCommandKind, commandHash: string): boolean {
    return this.pending.delete(this.key(repoKey, kind, commandHash));
  }

  revokeTrustedCommand(repoKey: string, kind: TrustedCommandKind, commandHash: string): boolean {
    return this.store.revokeTrustedCommand(repoKey, kind, commandHash);
  }

  /**
   * Provisions a newly created worktree according to `.coagent/worktree.json`.
   * - Declarative `copyFiles` and `symlinkPaths` run with strict realpath containment checks.
   * - `setupCommand` runs ONLY if previously trusted in `trusted_commands`; otherwise records a trust prompt and skips.
   * - If a trusted `setupCommand` fails or times out, throws an error so SpawnService cleans up the worktree.
   */
  async provisionWorktree(input: {
    leadRepo: string;
    worktreePath: string;
    runId: string;
    agentId: string;
    slotIndex: number;
  }): Promise<ProvisionResult> {
    const cfg = loadWorktreeConfig(input.leadRepo, this.options.dataDir);
    const res: ProvisionResult = { copied: [], symlinked: [], warnings: [], setupRan: false };
    if (!cfg) return res;

    const leadReal = fs.realpathSync(input.leadRepo);
    const wtReal = fs.realpathSync(input.worktreePath);

    for (const rel of cfg.copyFiles) {
      const src = path.resolve(leadReal, rel);
      const dest = path.resolve(wtReal, rel);
      if (!existsLstat(src)) {
        res.warnings.push(`copyFiles skipped missing source: ${rel}`);
        continue;
      }
      const srcReal = fs.realpathSync(src);
      if (!isInside(leadReal, srcReal) || srcReal === leadReal) {
        throw new Error(`copyFiles path "${rel}" resolves outside the lead repository`);
      }
      if (existsLstat(dest)) {
        res.warnings.push(`copyFiles skipped existing target: ${rel}`);
        continue;
      }
      const destDir = path.dirname(dest);
      fs.mkdirSync(destDir, { recursive: true });
      const destDirReal = fs.realpathSync(destDir);
      if (!isInside(wtReal, destDirReal)) {
        throw new Error(`copyFiles destination "${rel}" escapes the worktree`);
      }
      const stat = fs.statSync(srcReal);
      if (stat.isDirectory()) {
        fs.cpSync(srcReal, dest, { recursive: true, force: false, errorOnExist: true });
      } else {
        const tmp = path.join(destDirReal, `.coagent-copy-${crypto.randomBytes(6).toString('hex')}`);
        fs.copyFileSync(srcReal, tmp);
        fs.renameSync(tmp, dest);
      }
      res.copied.push(rel);
    }

    for (const rel of cfg.symlinkPaths) {
      const src = path.resolve(leadReal, rel);
      const dest = path.resolve(wtReal, rel);
      if (!existsLstat(src)) {
        res.warnings.push(`symlinkPaths skipped missing source: ${rel}`);
        continue;
      }
      const srcReal = fs.realpathSync(src);
      if (!isInside(leadReal, srcReal) || srcReal === leadReal) {
        throw new Error(`symlinkPaths path "${rel}" resolves outside the lead repository`);
      }
      if (existsLstat(dest)) {
        res.warnings.push(`symlinkPaths skipped existing target: ${rel}`);
        continue;
      }
      const destDir = path.dirname(dest);
      fs.mkdirSync(destDir, { recursive: true });
      const destDirReal = fs.realpathSync(destDir);
      if (!isInside(wtReal, destDirReal)) {
        throw new Error(`symlinkPaths destination "${rel}" escapes the worktree`);
      }
      fs.symlinkSync(srcReal, dest);
      res.symlinked.push(rel);
    }

    if (cfg.setupCommand) {
      const repoKey = await this.repoKey(input.leadRepo);
      const commandHash = hashCommand(cfg.setupCommand);
      if (!this.store.isCommandTrusted(repoKey, 'setup', commandHash)) {
        this.recordUntrusted({
          repoKey, repoPath: leadReal, kind: 'setup', command: cfg.setupCommand, commandHash, runId: input.runId,
        });
        res.setupSkippedReason = 'untrusted';
        res.warnings.push(`setupCommand was not executed because it has not been trusted yet (hash ${commandHash.slice(0, 10)}). Approve it in the CoAgent tab.`);
        return res;
      }
      const run = await this.runner()(cfg.setupCommand, {
        cwd: wtReal,
        env: {
          ...process.env,
          COAGENT_MAIN_REPO: leadReal,
          COAGENT_WORKTREE: wtReal,
          COAGENT_RUN_ID: input.runId,
          COAGENT_AGENT_ID: input.agentId,
          COAGENT_SLOT_INDEX: String(input.slotIndex),
        },
        timeoutMs: cfg.setupTimeoutSeconds * 1000,
        maxBytes: MAX_COMMAND_OUTPUT_BYTES,
      });
      res.setupRan = true;
      res.setupDurationMs = run.durationMs;
      if (!run.passed) {
        const reason = run.timedOut ? `timed out after ${cfg.setupTimeoutSeconds}s` : `exited with code ${run.exitCode ?? 'unknown'}`;
        const snippet = run.output ? `\n${utf8Truncate(run.output, 2_000)}` : '';
        throw new Error(`worktree setupCommand ${reason}: ${snippet}`);
      }
    }
    return res;
  }

  /**
   * Runs the repo's configured `verifyCommand` inside a worker worktree before opening a merge gate.
   * Returns null when no `verifyCommand` is configured.
   */
  async runVerifyCommand(input: {
    leadRepo: string;
    worktreePath: string;
    runId: string;
    agentId: string;
    slotIndex: number;
  }): Promise<{ result: VerifyResultDTO; required: boolean } | null> {
    const cfg = loadWorktreeConfig(input.leadRepo, this.options.dataDir);
    if (!cfg?.verifyCommand) return null;
    const leadReal = fs.realpathSync(input.leadRepo);
    const wtReal = fs.realpathSync(input.worktreePath);
    const repoKey = await this.repoKey(input.leadRepo);
    const commandHash = hashCommand(cfg.verifyCommand);

    if (!this.store.isCommandTrusted(repoKey, 'verify', commandHash)) {
      this.recordUntrusted({
        repoKey, repoPath: leadReal, kind: 'verify', command: cfg.verifyCommand, commandHash, runId: input.runId,
      });
      return {
        required: cfg.verifyRequired,
        result: {
          command: cfg.verifyCommand,
          commandHash,
          exitCode: null,
          passed: false,
          durationMs: 0,
          output: 'verifyCommand was skipped because it has not been trusted yet. Approve it in the CoAgent tab.',
          truncated: false,
          skippedReason: 'untrusted',
        },
      };
    }

    const run = await this.runner()(cfg.verifyCommand, {
      cwd: wtReal,
      env: {
        ...process.env,
        COAGENT_MAIN_REPO: leadReal,
        COAGENT_WORKTREE: wtReal,
        COAGENT_RUN_ID: input.runId,
        COAGENT_AGENT_ID: input.agentId,
        COAGENT_SLOT_INDEX: String(input.slotIndex),
      },
      timeoutMs: cfg.verifyTimeoutSeconds * 1000,
      maxBytes: MAX_COMMAND_OUTPUT_BYTES,
    });
    return {
      required: cfg.verifyRequired,
      result: {
        command: cfg.verifyCommand,
        commandHash,
        exitCode: run.exitCode,
        passed: run.passed,
        durationMs: run.durationMs,
        output: run.output,
        truncated: run.truncated,
        ...(run.timedOut ? { skippedReason: 'timeout' } : {}),
      },
    };
  }
}

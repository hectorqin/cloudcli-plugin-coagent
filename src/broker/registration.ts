import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const MCP_NAME = 'coagent';
/** wait_for_agents and inline approvals keep a tool call open; both clients default to far shorter limits. */
export const TOOL_TIMEOUT_MS = 2 * 60 * 60 * 1000;

export interface RegistrationPaths {
  claudeJson: string;
  codexToml: string;
  antigravityJson: string;
  claudeSkill: string;
  codexSkill: string;
  sourceSkill?: string;
}
const defaultPaths = (): RegistrationPaths => ({
  claudeJson: path.join(os.homedir(), '.claude.json'),
  codexToml: path.join(os.homedir(), '.codex', 'config.toml'),
  antigravityJson: path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json'),
  claudeSkill: path.join(os.homedir(), '.claude', 'skills', MCP_NAME),
  codexSkill: path.join(os.homedir(), '.agents', 'skills', MCP_NAME),
});

export const SKILL_MARKER = '.coagent-owned';
const SKILL_MARKER_CONTENT = 'Managed by the CloudCLI CoAgent plugin.\n';
export const ANTIGRAVITY_OWNER_ENV = 'COAGENT_MCP_OWNER';
export const ANTIGRAVITY_OWNER = 'cloudcli-coagent';

const tomlStr = (s: string) => JSON.stringify(s); // TOML basic strings share JSON's escaping for our inputs

export function codexBlock(node: string, shim: string): string {
  return [
    `[mcp_servers.${MCP_NAME}]`,
    `command = ${tomlStr(node)}`,
    `args = [${tomlStr(shim)}]`,
    // Without this, Codex asks for approval on every MCP tool call and non-interactive workers fail the call.
    'default_tools_approval_mode = "approve"',
    `tool_timeout_sec = ${TOOL_TIMEOUT_MS / 1000}`,
  ].join('\n');
}

const SECTION_RE = new RegExp(String.raw`^\[mcp_servers\.${MCP_NAME}\][^\n]*\n(?:(?!\[)[^\n]*\n?)*`, 'm');

/** Returns the new TOML text, or null if it already contains exactly our block. Pure for testing. */
export function upsertCodexToml(current: string, block: string): string | null {
  const m = current.match(SECTION_RE);
  if (m) {
    if (m[0].trim() === block.trim()) return null;
    return current.replace(SECTION_RE, `${block}\n\n`);
  }
  return `${current.replace(/\s*$/, '')}${current.trim() ? '\n\n' : ''}${block}\n`;
}

export function removeCodexSection(current: string): string | null {
  return SECTION_RE.test(current) ? current.replace(SECTION_RE, '') : null;
}

type JsonObject = Record<string, unknown>;
const object = (value: unknown): value is JsonObject => !!value && typeof value === 'object' && !Array.isArray(value);

/** Gemini/Antigravity MCP JSON. A same-name user entry is never claimed or overwritten. */
export function upsertAntigravityJson(current: string, node: string, shim: string): { text: string | null; status: string } {
  const root = current.trim() ? JSON.parse(current) as unknown : {};
  if (!object(root)) throw new Error('Antigravity MCP config root must be a JSON object');
  const servers = root.mcpServers === undefined ? {} : root.mcpServers;
  if (!object(servers)) throw new Error('Antigravity MCP config mcpServers must be a JSON object');
  const existing = servers[MCP_NAME];
  const owned = object(existing) && object(existing.env) && existing.env[ANTIGRAVITY_OWNER_ENV] === ANTIGRAVITY_OWNER;
  if (existing !== undefined && !owned) return { text: null, status: 'skipped: user-managed entry' };
  const entry = { command: node, args: [shim], env: { ...(owned ? existing.env as JsonObject : {}), [ANTIGRAVITY_OWNER_ENV]: ANTIGRAVITY_OWNER } };
  if (owned && JSON.stringify(existing) === JSON.stringify(entry)) return { text: null, status: 'registered' };
  const next = { ...root, mcpServers: { ...servers, [MCP_NAME]: entry } };
  return { text: `${JSON.stringify(next, null, 2)}\n`, status: 'registered (updated)' };
}

export function removeAntigravityJson(current: string): { text: string | null; status: string } {
  if (!current.trim()) return { text: null, status: 'removed' };
  const root = JSON.parse(current) as unknown;
  if (!object(root)) throw new Error('Antigravity MCP config root must be a JSON object');
  const servers = root.mcpServers;
  if (!object(servers) || servers[MCP_NAME] === undefined) return { text: null, status: 'removed' };
  const entry = servers[MCP_NAME];
  if (!object(entry) || !object(entry.env) || entry.env[ANTIGRAVITY_OWNER_ENV] !== ANTIGRAVITY_OWNER) {
    return { text: null, status: 'skipped: user-managed entry' };
  }
  const nextServers = { ...servers };
  delete nextServers[MCP_NAME];
  return { text: `${JSON.stringify({ ...root, mcpServers: nextServers }, null, 2)}\n`, status: 'removed' };
}

function claudeEntryMatches(file: string, node: string, shim: string): boolean {
  try {
    const e = JSON.parse(fs.readFileSync(file, 'utf8'))?.mcpServers?.[MCP_NAME];
    return !!e && e.command === node && Array.isArray(e.args) && e.args.length === 1 && e.args[0] === shim
      && e.timeout === TOOL_TIMEOUT_MS;
  } catch {
    return false;
  }
}

function writeAtomic(file: string, text: string, backup = true) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (backup && fs.existsSync(file) && !fs.existsSync(`${file}.coagent.bak`)) fs.copyFileSync(file, `${file}.coagent.bak`);
  const tmp = `${file}.coagent.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  try {
    fs.writeFileSync(tmp, text, { flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export const skillSourcePath = (shim: string) => path.resolve(path.dirname(shim), '..', 'skills', MCP_NAME, 'SKILL.md');

/** Install only into a new directory or one carrying our ownership marker. */
export function installSkill(source: string, directory: string): string {
  const marker = path.join(directory, SKILL_MARKER);
  const target = path.join(directory, 'SKILL.md');
  if (fs.existsSync(directory) && !fs.existsSync(marker)) {
    return 'skipped: user-managed skill';
  }
  fs.mkdirSync(directory, { recursive: true });
  // Claim ownership before the content write, so an interrupted first install can repair itself next time.
  fs.writeFileSync(marker, SKILL_MARKER_CONTENT);
  const content = fs.readFileSync(source, 'utf8');
  if (fs.existsSync(target) && fs.lstatSync(target).isFile() && fs.readFileSync(target, 'utf8') === content) return 'registered';
  // Atomic rename replaces a hostile/stale SKILL.md symlink instead of following it.
  writeAtomic(target, content, false);
  return 'registered (updated)';
}

/** Remove only files we own, preserving any user files that share the directory. */
export function removeSkill(directory: string): string {
  if (!fs.existsSync(directory)) return 'removed';
  const marker = path.join(directory, SKILL_MARKER);
  if (!fs.existsSync(marker)) return 'skipped: user-managed skill';
  fs.rmSync(path.join(directory, 'SKILL.md'), { force: true });
  fs.rmSync(marker, { force: true });
  try { fs.rmdirSync(directory); } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOTEMPTY') throw e;
  }
  return 'removed';
}

/**
 * Registers the shim as a user-level MCP server for Claude, Codex and Antigravity, idempotently.
 * Claude's ~/.claude.json is rewritten by running Claude processes, so we go through `claude mcp` instead of editing it.
 */
export async function ensureRegistered(shim: string, node = process.execPath, p = defaultPaths()): Promise<Record<string, string>> {
  const status: Record<string, string> = {};

  try {
    if (claudeEntryMatches(p.claudeJson, node, shim)) {
      status.claude = 'registered';
    } else {
      await exec('claude', ['mcp', 'remove', '-s', 'user', MCP_NAME]).catch(() => undefined);
      // add-json, because `timeout` (per-server tool-call and idle limit) has no flag on `claude mcp add`.
      await exec('claude', ['mcp', 'add-json', '-s', 'user', MCP_NAME,
        JSON.stringify({ type: 'stdio', command: node, args: [shim], timeout: TOOL_TIMEOUT_MS })]);
      status.claude = claudeEntryMatches(p.claudeJson, node, shim) ? 'registered (updated)' : 'failed: entry not found after add';
    }
  } catch (e) {
    status.claude = `failed: ${(e as Error).message.split('\n')[0]}`;
  }

  try {
    const current = fs.existsSync(p.codexToml) ? fs.readFileSync(p.codexToml, 'utf8') : '';
    const next = upsertCodexToml(current, codexBlock(node, shim));
    if (next === null) status.codex = 'registered';
    else { writeAtomic(p.codexToml, next); status.codex = 'registered (updated)'; }
  } catch (e) {
    status.codex = `failed: ${(e as Error).message.split('\n')[0]}`;
  }
  try {
    const current = fs.existsSync(p.antigravityJson) ? fs.readFileSync(p.antigravityJson, 'utf8') : '';
    const next = upsertAntigravityJson(current, node, shim);
    if (next.text !== null) writeAtomic(p.antigravityJson, next.text);
    status.antigravity = next.status;
  } catch (e) {
    status.antigravity = `failed: ${(e as Error).message.split('\n')[0]}`;
  }
  const sourceSkill = p.sourceSkill ?? skillSourcePath(shim);
  for (const [key, directory] of [['claude-skill', p.claudeSkill], ['codex-skill', p.codexSkill]] as const) {
    try { status[key] = installSkill(sourceSkill, directory); }
    catch (e) { status[key] = `failed: ${(e as Error).message.split('\n')[0]}`; }
  }
  return status;
}

export async function unregister(p = defaultPaths()): Promise<Record<string, string>> {
  const status: Record<string, string> = {};
  try {
    await exec('claude', ['mcp', 'remove', '-s', 'user', MCP_NAME]);
    status.claude = 'removed';
  } catch (e) {
    status.claude = `not removed: ${(e as Error).message.split('\n')[0]}`;
  }
  try {
    const current = fs.existsSync(p.codexToml) ? fs.readFileSync(p.codexToml, 'utf8') : '';
    const next = removeCodexSection(current);
    if (next !== null) writeAtomic(p.codexToml, next);
    status.codex = 'removed';
  } catch (e) {
    status.codex = `not removed: ${(e as Error).message.split('\n')[0]}`;
  }
  try {
    const current = fs.existsSync(p.antigravityJson) ? fs.readFileSync(p.antigravityJson, 'utf8') : '';
    const next = removeAntigravityJson(current);
    if (next.text !== null) writeAtomic(p.antigravityJson, next.text);
    status.antigravity = next.status;
  } catch (e) {
    status.antigravity = `not removed: ${(e as Error).message.split('\n')[0]}`;
  }
  for (const [key, directory] of [['claude-skill', p.claudeSkill], ['codex-skill', p.codexSkill]] as const) {
    try { status[key] = removeSkill(directory); }
    catch (e) { status[key] = `not removed: ${(e as Error).message.split('\n')[0]}`; }
  }
  return status;
}

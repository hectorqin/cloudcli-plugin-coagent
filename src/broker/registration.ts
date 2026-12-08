import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { PROVIDER_IDS, providerSpec, type McpRegistration } from '../shared/providers.js';

const exec = promisify(execFile);
export const MCP_NAME = 'coagent';
export const SKILL_NAMES = ['coagent', 'coagent-delegate'] as const;
/** wait_for_agents and inline approvals keep a tool call open; both clients default to far shorter limits. */
export const TOOL_TIMEOUT_MS = 2 * 60 * 60 * 1000;

/** Every provider's MCP config and skill directory are resolved against `home` (see shared/providers.ts). */
export interface RegistrationPaths {
  home: string;
  sourceSkill?: string;
  sourceSkillsDir?: string;
}
const defaultPaths = (): RegistrationPaths => ({ home: os.homedir() });

export const SKILL_MARKER = '.coagent-owned';
const SKILL_MARKER_CONTENT = 'Managed by the CloudCLI CoAgent plugin.\n';
/** Marks an `mcpServers.coagent` JSON entry as ours, so a same-name user entry is never claimed or removed. */
export const MCP_OWNER_ENV = 'COAGENT_MCP_OWNER';
export const MCP_OWNER = 'cloudcli-coagent';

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

/** An `mcpServers` JSON config (Antigravity/Gemini style). A same-name user entry is never claimed or overwritten. */
export function upsertOwnedMcpJson(current: string, node: string, shim: string,
  toolTimeoutKey?: string): { text: string | null; status: string } {
  const root = current.trim() ? JSON.parse(current) as unknown : {};
  if (!object(root)) throw new Error('MCP config root must be a JSON object');
  const servers = root.mcpServers === undefined ? {} : root.mcpServers;
  if (!object(servers)) throw new Error('MCP config mcpServers must be a JSON object');
  const existing = servers[MCP_NAME];
  const owned = object(existing) && object(existing.env) && existing.env[MCP_OWNER_ENV] === MCP_OWNER;
  if (existing !== undefined && !owned) return { text: null, status: 'skipped: user-managed entry' };
  const entry = {
    command: node,
    args: [shim],
    env: { ...(owned ? existing.env as JsonObject : {}), [MCP_OWNER_ENV]: MCP_OWNER },
    ...(toolTimeoutKey ? { [toolTimeoutKey]: TOOL_TIMEOUT_MS / 1000 } : {}),
  };
  if (owned && JSON.stringify(existing) === JSON.stringify(entry)) return { text: null, status: 'registered' };
  const next = { ...root, mcpServers: { ...servers, [MCP_NAME]: entry } };
  return { text: `${JSON.stringify(next, null, 2)}\n`, status: 'registered (updated)' };
}

export function removeOwnedMcpJson(current: string): { text: string | null; status: string } {
  if (!current.trim()) return { text: null, status: 'removed' };
  const root = JSON.parse(current) as unknown;
  if (!object(root)) throw new Error('MCP config root must be a JSON object');
  const servers = root.mcpServers;
  if (!object(servers) || servers[MCP_NAME] === undefined) return { text: null, status: 'removed' };
  const entry = servers[MCP_NAME];
  if (!object(entry) || !object(entry.env) || entry.env[MCP_OWNER_ENV] !== MCP_OWNER) {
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

export const skillSourcePath = (shim: string, name: string = MCP_NAME) =>
  path.resolve(path.dirname(shim), '..', 'skills', name, 'SKILL.md');

function resolveSkillSource(shim: string, p: RegistrationPaths, name: string): string {
  if (p.sourceSkillsDir) return path.join(p.sourceSkillsDir, name, 'SKILL.md');
  if (p.sourceSkill) {
    return name === MCP_NAME
      ? p.sourceSkill
      : path.resolve(path.dirname(p.sourceSkill), '..', name, 'SKILL.md');
  }
  return skillSourcePath(shim, name);
}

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

const firstLine = (e: unknown) => (e as Error).message.split('\n')[0];
const readOrEmpty = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');

async function registerMcp(mcp: McpRegistration, file: string, node: string, shim: string): Promise<string> {
  switch (mcp.kind) {
    case 'claude-cli': {
      if (claudeEntryMatches(file, node, shim)) return 'registered';
      await exec('claude', ['mcp', 'remove', '-s', 'user', MCP_NAME]).catch(() => undefined);
      // add-json, because `timeout` (per-server tool-call and idle limit) has no flag on `claude mcp add`.
      await exec('claude', ['mcp', 'add-json', '-s', 'user', MCP_NAME,
        JSON.stringify({ type: 'stdio', command: node, args: [shim], timeout: TOOL_TIMEOUT_MS })]);
      return claudeEntryMatches(file, node, shim) ? 'registered (updated)' : 'failed: entry not found after add';
    }
    case 'codex-toml': {
      const next = upsertCodexToml(readOrEmpty(file), codexBlock(node, shim));
      if (next === null) return 'registered';
      writeAtomic(file, next);
      return 'registered (updated)';
    }
    case 'mcp-json': {
      const next = upsertOwnedMcpJson(readOrEmpty(file), node, shim, mcp.toolTimeoutKey);
      if (next.text !== null) writeAtomic(file, next.text);
      return next.status;
    }
  }
}

async function unregisterMcp(mcp: McpRegistration, file: string): Promise<string> {
  switch (mcp.kind) {
    case 'claude-cli':
      await exec('claude', ['mcp', 'remove', '-s', 'user', MCP_NAME]);
      return 'removed';
    case 'codex-toml': {
      const next = removeCodexSection(readOrEmpty(file));
      if (next !== null) writeAtomic(file, next);
      return 'removed';
    }
    case 'mcp-json': {
      const next = removeOwnedMcpJson(readOrEmpty(file));
      if (next.text !== null) writeAtomic(file, next.text);
      return next.status;
    }
  }
}

/** Registration status keys: `<provider>` for the MCP entry and `<provider>-skill` for the skill. */
export const registrationKeys = (): string[] => PROVIDER_IDS.flatMap((id) =>
  providerSpec(id).skillDir ? [id, `${id}-skill`] : [id]);

function combineInstallStatuses(statuses: string[]): string {
  const skipped = statuses.find((s) => s.startsWith('skipped:'));
  if (skipped) return skipped;
  return statuses.some((s) => s === 'registered (updated)') ? 'registered (updated)' : 'registered';
}

function combineRemoveStatuses(statuses: string[]): string {
  const skipped = statuses.find((s) => s.startsWith('skipped:'));
  return skipped ?? 'removed';
}

/**
 * Installs all shipped CoAgent skills (`coagent`, `coagent-delegate`) into each provider's skills root.
 * Providers sharing the same root (e.g. Codex and Antigravity both use `~/.agents/skills`) are processed once per pass.
 */
export function installProviderSkills(shim: string, p = defaultPaths()): Record<string, string> {
  const status: Record<string, string> = {};
  const byRoot = new Map<string, string>();
  for (const id of PROVIDER_IDS) {
    const dir = providerSpec(id).skillDir;
    if (!dir) continue;
    const skillsRoot = path.dirname(path.join(p.home, ...dir));
    const cached = byRoot.get(skillsRoot);
    if (cached !== undefined) {
      status[`${id}-skill`] = cached;
      continue;
    }
    try {
      const results = SKILL_NAMES.map((name) =>
        installSkill(resolveSkillSource(shim, p, name), path.join(skillsRoot, name)));
      const combined = combineInstallStatuses(results);
      byRoot.set(skillsRoot, combined);
      status[`${id}-skill`] = combined;
    } catch (e) {
      const failed = `failed: ${firstLine(e)}`;
      byRoot.set(skillsRoot, failed);
      status[`${id}-skill`] = failed;
    }
  }
  return status;
}

/** Removes owned CoAgent skills from each provider's skills root, preserving user-managed skills. */
export function removeProviderSkills(p = defaultPaths()): Record<string, string> {
  const status: Record<string, string> = {};
  const byRoot = new Map<string, string>();
  for (const id of PROVIDER_IDS) {
    const dir = providerSpec(id).skillDir;
    if (!dir) continue;
    const skillsRoot = path.dirname(path.join(p.home, ...dir));
    const cached = byRoot.get(skillsRoot);
    if (cached !== undefined) {
      status[`${id}-skill`] = cached;
      continue;
    }
    try {
      const results = SKILL_NAMES.map((name) => removeSkill(path.join(skillsRoot, name)));
      const combined = combineRemoveStatuses(results);
      byRoot.set(skillsRoot, combined);
      status[`${id}-skill`] = combined;
    } catch (e) {
      const failed = `not removed: ${firstLine(e)}`;
      byRoot.set(skillsRoot, failed);
      status[`${id}-skill`] = failed;
    }
  }
  return status;
}

/**
 * Registers the shim as a user-level MCP server for every provider, plus the skills where the provider has a skillDir,
 * idempotently. Claude's ~/.claude.json is rewritten by running Claude processes, so it goes through `claude mcp`.
 */
export async function ensureRegistered(shim: string, node = process.execPath, p = defaultPaths()): Promise<Record<string, string>> {
  const status: Record<string, string> = {};
  for (const id of PROVIDER_IDS) {
    const spec = providerSpec(id);
    try { status[id] = await registerMcp(spec.mcp, path.join(p.home, ...spec.mcp.file), node, shim); }
    catch (e) { status[id] = `failed: ${firstLine(e)}`; }
  }
  Object.assign(status, installProviderSkills(shim, p));
  return status;
}

export async function unregister(p = defaultPaths()): Promise<Record<string, string>> {
  const status: Record<string, string> = {};
  for (const id of PROVIDER_IDS) {
    const spec = providerSpec(id);
    try { status[id] = await unregisterMcp(spec.mcp, path.join(p.home, ...spec.mcp.file)); }
    catch (e) { status[id] = `not removed: ${firstLine(e)}`; }
  }
  Object.assign(status, removeProviderSkills(p));
  return status;
}

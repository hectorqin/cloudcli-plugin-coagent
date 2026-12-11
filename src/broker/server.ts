/** Loopback HTTP broker for the MCP shim and CloudCLI-proxied tab. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ToolRequest } from '../shared/protocol.js';
import { PROTOCOL_VERSION, VERSION } from '../shared/version.js';

const cursorInt = (value: string | null): number | null => {
  if (value === null) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};
import { Broker, ToolError } from './broker.js';
import { HttpCloudCli } from './cloudcli.js';
import { Git } from './git.js';
import { brokerLog, writeLog } from './log.js';
import { DATA_DIR, DB_FILE, RUNTIME_FILE } from './paths.js';
import { filePrompts } from './prompts.js';
import { ensureRegistered, registrationKeys, unregister } from './registration.js';
import { acquireLeaseBeforeMigration, Store } from './store.js';
import { DB_LEASE_MS } from './constants.js';

const MAX_BODY = 1024 * 1024;
const NONCE_TTL = 5 * 60_000;
const MAX_NONCES = 16;

export class HttpError extends Error { constructor(public code: number, msg: string) { super(msg); } }

function existingStat(file: string): fs.Stats | null {
  try { return fs.lstatSync(file); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

function assertOwned(file: string, st: fs.Stats) {
  if (st.isSymbolicLink()) throw new Error(`refusing to start: ${file} must not be a symbolic link`);
  if (process.getuid === undefined) return;
  const uid = process.getuid();
  const actual = st.uid;
  if (actual !== uid) throw new Error(`refusing to start: ${file} is owned by uid ${actual}, expected uid ${uid}`);
}

export function secureDataPaths(dataDir = DATA_DIR, runtimeFile = RUNTIME_FILE) {
  const dataStat = existingStat(dataDir);
  if (dataStat) assertOwned(dataDir, dataStat);
  else fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dataDir, 0o700);
  const runtimeStat = existingStat(runtimeFile);
  if (runtimeStat) {
    assertOwned(runtimeFile, runtimeStat);
    fs.chmodSync(runtimeFile, 0o600);
  }
}

export async function readJson(req: http.IncomingMessage, limit = MAX_BODY): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += b.length;
    if (size > limit) { req.resume(); throw new HttpError(413, `request body exceeds ${limit} bytes`); }
    chunks.push(b);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'invalid JSON'); }
}

function validHost(req: http.IncomingMessage) {
  const port = req.socket.localPort;
  return !!port && (req.headers.host === `127.0.0.1:${port}` || req.headers.host === `localhost:${port}`);
}

export interface HandlerDeps {
  broker: Broker;
  store: Store;
  cloudcli: HttpCloudCli;
  token: string;
  dbFile: string;
  registration: () => Record<string, string>;
  register: (action: unknown) => Promise<Record<string, string>>;
  now?: () => number;
}

export function createHandler(d: HandlerDeps): http.RequestListener {
  const nonces = new Map<string, number>();
  const now = d.now ?? Date.now;
  const tabAuthorized = (req: http.IncomingMessage) => Object.entries(req.headers).some(
    ([k, v]) => k.startsWith('x-plugin-secret-') && typeof v === 'string' && d.cloudcli.verifyApiKey(v),
  );
  const config = () => ({
    roleProviders: d.broker.roleProviders(), autoRegister: d.store.getJson('autoRegister', true),
    quotaBackoffMinutes: d.broker.quotaBackoffMinutes(),
    providerCaps: d.broker.providerCaps(),
    providersEnabled: d.broker.providersEnabled(),
    reviewExemptRoles: d.broker.reviewExemptRoles(),
    adhocIdleMinutes: d.broker.adhocIdleMinutes(),
    adhocBudgetTokens: d.broker.adhocBudgetTokens(),
    delegateDefaultProvider: d.broker.delegateDefaultProvider(),
  });

  async function route(req: http.IncomingMessage, url: URL): Promise<unknown> {
    const method = req.method ?? 'GET';
    const p = url.pathname.replace(/\/+$/, '') || '/';
    if (!validHost(req)) throw new HttpError(400, 'invalid Host header: expected 127.0.0.1 or localhost on the listening port');
    if (req.headers.origin !== undefined) throw new HttpError(403, 'browser-originated requests are not allowed');
    if (['POST', 'PUT', 'PATCH'].includes(method) && !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
      throw new HttpError(415, 'content-type must be application/json');
    }
    if (p === '/mcp/tool' && method === 'POST') {
      const protocol = req.headers['x-coagent-protocol'];
      if (protocol !== undefined && protocol !== String(PROTOCOL_VERSION)) {
        throw new HttpError(426, `CoAgent protocol mismatch: broker requires ${PROTOCOL_VERSION}. Restart this session to update the coagent tools.`);
      }
      if (req.headers['x-coagent-token'] !== d.token) throw new HttpError(401, 'bad token');
      return d.broker.handleTool((await readJson(req)) as unknown as ToolRequest);
    }

    const authorized = tabAuthorized(req);
    if (!authorized && !d.cloudcli.apiKeyConfigured()) {
      if (p === '/state' && method === 'GET') return {
        setup: { apiKeyConfigured: false, registration: d.registration(), autoRegister: d.store.getJson('autoRegister', true) },
        me: null, current: null, runs: [],
      };
      if (p === '/setup/nonce' && method === 'GET') {
        for (const [value, expires] of nonces) if (expires <= now()) nonces.delete(value);
        while (nonces.size >= MAX_NONCES) nonces.delete(nonces.keys().next().value!);
        const value = crypto.randomBytes(18).toString('base64url');
        const expires = now() + NONCE_TTL;
        nonces.set(value, expires);
        return { nonce: value, expiresAt: new Date(expires).toISOString() };
      }
      if (p === '/setup' && method === 'POST') {
        const body = await readJson(req);
        const supplied = typeof body.nonce === 'string' ? body.nonce : '';
        const expires = nonces.get(supplied);
        const valid = expires !== undefined && expires > now();
        // Protects against stray local web pages/processes, not another process running as the same Unix user.
        if (valid) nonces.delete(supplied);
        else if (expires !== undefined) nonces.delete(supplied);
        if (!valid) throw new HttpError(403, 'missing, expired, or already-used setup nonce');
        await d.cloudcli.saveApiKey(String(body.apiKey ?? ''));
        return { ok: true };
      }
    }
    if (!authorized) throw new HttpError(401, 'set the plugin secret "apiKey" to a CloudCLI API key');

    if (p === '/setup' && method === 'POST') { await d.cloudcli.saveApiKey(String((await readJson(req)).apiKey ?? '')); return { ok: true }; }
    if (p === '/state' && method === 'GET') return d.broker.state(url.searchParams.get('session'), url.searchParams.get('run'),
      cursorInt(url.searchParams.get('before_event')), cursorInt(url.searchParams.get('before_message')),
      cursorInt(url.searchParams.get('after_event')), cursorInt(url.searchParams.get('after_message')),
      url.searchParams.get('archived') === '1');
    if (p === '/state/version' && method === 'GET') {
      const run = url.searchParams.get('run'), session = url.searchParams.get('session');
      if (!run && !session) throw new HttpError(400, 'run or session is required');
      return d.broker.stateVersion(session, run);
    }
    if (p === '/diagnostics' && method === 'GET') return {
      version: VERSION, protocol: PROTOCOL_VERSION, node: process.version,
      db: { path: d.dbFile, ...d.store.diagnostics(now()) }, registration: d.registration(),
      cloudcli: await d.cloudcli.health(2000),
    };
    const resultMatch = p.match(/^\/agents\/([^/]+)\/result$/);
    if (resultMatch && method === 'GET') {
      let worker: string;
      try { worker = decodeURIComponent(resultMatch[1]); } catch { throw new HttpError(400, 'malformed agent id encoding'); }
      const agent = d.store.agent(worker);
      if (!agent) throw new HttpError(404, `No agent ${worker}`);
      return d.store.resultDetails(worker);
    }
    if (p === '/config' && method === 'GET') return config();
    if (p === '/config' && method === 'PUT') {
      const body = await readJson(req);
      if (body.roleProviders && typeof body.roleProviders === 'object') d.broker.setRoleProviders(body.roleProviders as Record<string, string>);
      if (typeof body.autoRegister === 'boolean') d.store.setJson('autoRegister', body.autoRegister);
      if (body.quotaBackoffMinutes !== undefined) d.broker.setQuotaBackoffMinutes(body.quotaBackoffMinutes);
      if (body.providerCaps !== undefined) d.broker.setProviderCaps(body.providerCaps);
      if (body.providersEnabled !== undefined) d.broker.setProvidersEnabled(body.providersEnabled);
      if (body.reviewExemptRoles !== undefined) d.broker.setReviewExemptRoles(body.reviewExemptRoles);
      if (body.adhocIdleMinutes !== undefined) d.broker.setAdhocIdleMinutes(body.adhocIdleMinutes);
      if (body.adhocBudgetTokens !== undefined) d.broker.setAdhocBudgetTokens(body.adhocBudgetTokens);
      if (body.delegateDefaultProvider !== undefined) d.broker.setDelegateDefaultProvider(body.delegateDefaultProvider);
      return config();
    }
    if (p === '/registration' && method === 'POST') {
      const action = (await readJson(req)).action;
      if (action !== 'register' && action !== 'unregister') throw new HttpError(400, 'action must be "register" or "unregister"');
      // Persist the user's intent first, so a failed unregister still stops the next startup from re-registering.
      d.store.setJson('autoRegister', action === 'register');
      return d.register(action);
    }
    if (p === '/trusted-commands' && method === 'POST') {
      const body = await readJson(req);
      const repoKey = typeof body.repoKey === 'string' && body.repoKey.trim() ? body.repoKey.trim() : null;
      const kind = body.kind === 'setup' || body.kind === 'verify' ? body.kind : null;
      const commandHash = typeof body.commandHash === 'string' && body.commandHash.trim() ? body.commandHash.trim() : null;
      const command = typeof body.command === 'string' && body.command.trim() ? body.command.trim() : null;
      if (!repoKey || !kind || !commandHash || !command) throw new HttpError(400, 'repoKey, kind ("setup"|"verify"), commandHash, and command are required');
      try { return d.broker.trustCommand(repoKey, kind, commandHash, command); }
      catch (e) { throw new HttpError(400, (e as Error).message); }
    }
    if (p === '/trusted-commands/dismiss' && method === 'POST') {
      const body = await readJson(req);
      const repoKey = typeof body.repoKey === 'string' && body.repoKey.trim() ? body.repoKey.trim() : null;
      const kind = body.kind === 'setup' || body.kind === 'verify' ? body.kind : null;
      const commandHash = typeof body.commandHash === 'string' && body.commandHash.trim() ? body.commandHash.trim() : null;
      if (!repoKey || !kind || !commandHash) throw new HttpError(400, 'repoKey, kind ("setup"|"verify"), and commandHash are required');
      return d.broker.dismissTrustPrompt(repoKey, kind, commandHash);
    }
    if (p === '/trusted-commands' && method === 'DELETE') {
      const repoKey = url.searchParams.get('repoKey')?.trim() || null;
      const kind = url.searchParams.get('kind') === 'setup' || url.searchParams.get('kind') === 'verify' ? url.searchParams.get('kind') as 'setup' | 'verify' : null;
      const commandHash = url.searchParams.get('commandHash')?.trim() || null;
      if (!repoKey || !kind || !commandHash) throw new HttpError(400, 'repoKey, kind ("setup"|"verify"), and commandHash query parameters are required');
      return d.broker.revokeTrustedCommand(repoKey, kind, commandHash);
    }
    let match: RegExpMatchArray | null;
    if ((match = p.match(/^\/gates\/(\d+)\/diff$/)) && method === 'GET') return d.broker.gateDiff(Number(match[1]));
    if ((match = p.match(/^\/gates\/(\d+)\/review$/)) && method === 'POST') return d.broker.sendGateToReview(Number(match[1]));
    if ((match = p.match(/^\/gates\/(\d+)\/request-changes$/)) && method === 'POST') {
      const body = await readJson(req);
      return d.broker.requestGateChanges(Number(match[1]), body.comments, body.summary ?? null);
    }
    if ((match = p.match(/^\/gates\/(\d+)$/)) && method === 'POST') {
      const body = await readJson(req);
      return d.broker.decideGate(Number(match[1]), body.approve === true, typeof body.comment === 'string' && body.comment.trim() ? body.comment.trim() : null);
    }
    if ((match = p.match(/^\/agents\/([\w-]+)\/messages$/)) && method === 'POST') {
      const body = await readJson(req);
      const note = d.broker.userMessage(match[1], String(body.body ?? ''));
      return { ok: true, ...(note ? { note } : {}) };
    }
    if ((match = p.match(/^\/agents\/([\w-]+)\/pr-status$/)) && method === 'POST') return d.broker.prStatus(match[1]);
    // Continue a paused, failed or interrupted worker in its own session (a paused one: "Resume now").
    if ((match = p.match(/^\/agents\/([\w-]+)\/resume$/)) && method === 'POST') {
      return { ok: true, text: d.broker.resumeWorker(match[1], 'user') };
    }
    if ((match = p.match(/^\/agents\/([\w-]+)\/cancel-resume$/)) && method === 'POST') {
      return { ok: true, text: d.broker.cancelAutoResume(match[1]) };
    }
    if ((match = p.match(/^\/agents\/([\w-]+)\/abort$/)) && method === 'POST') {
      return { ok: true, ...(await d.broker.abortAgent(match[1], null)) };
    }
    if ((match = p.match(/^\/agents\/([\w-]+)\/end$/)) && method === 'POST') {
      const body = await readJson(req);
      return { ok: true, text: await d.broker.endAgent(match[1], body.removeWorktree === true, null, body.abort === true) };
    }
    if ((match = p.match(/^\/runs\/([\w-]+)\/end$/)) && method === 'POST') {
      const body = await readJson(req); return { ok: true, ...(await d.broker.endRun(match[1], body.removeWorktrees === true)) };
    }
    if ((match = p.match(/^\/runs\/([\w-]+)\/archive$/)) && method === 'POST') {
      const body = await readJson(req); return d.broker.archiveRun(match[1], true, String(body.agentId ?? ''));
    }
    if ((match = p.match(/^\/runs\/([\w-]+)\/unarchive$/)) && method === 'POST') {
      const body = await readJson(req); return d.broker.archiveRun(match[1], false, String(body.agentId ?? ''));
    }
    if ((match = p.match(/^\/runs\/([\w-]+)\/report$/)) && method === 'GET') return { report: d.broker.runReport(match[1], false) };
    if ((match = p.match(/^\/runs\/([\w-]+)\/branches\/delete-merged$/)) && method === 'POST') {
      const body = await readJson(req);
      return d.broker.deleteMergedBranchesForActor(match[1], String(body.agentId ?? ''));
    }
    if ((match = p.match(/^\/runs\/([\w-]+)\/workspaces\/event$/)) && method === 'POST') {
      const body = await readJson(req);
      if (body.type !== 'workspace_archived' && body.type !== 'workspace_deleted' && body.type !== 'workspace_cleanup_failed') throw new HttpError(400, 'invalid workspace event type');
      if (body.kind !== 'project' && body.kind !== 'session') throw new HttpError(400, 'invalid workspace event kind');
      if (body.type === 'workspace_cleanup_failed') {
        if ((body.action !== 'archive' && body.action !== 'delete') || typeof body.target !== 'string' || !body.target
          || typeof body.error !== 'string' || !body.error) throw new HttpError(400, 'invalid workspace cleanup failure');
        return d.broker.recordWorkspaceEvent(match[1], String(body.agentId ?? ''), body.type, body.kind,
          { target: body.target, action: body.action, error: body.error.slice(0, 2_000) });
      }
      return d.broker.recordWorkspaceEvent(match[1], String(body.agentId ?? ''), body.type, body.kind);
    }
    throw new HttpError(404, 'not found');
  }

  return async (req, res) => {
    res.setHeader('content-type', 'application/json');
    try { res.end(JSON.stringify(await route(req, new URL(req.url ?? '/', 'http://localhost')))); }
    catch (e) {
      const code = e instanceof HttpError || e instanceof ToolError ? e.code : 500;
      if (code >= 500) writeLog('error', 'HTTP request failed', { method: req.method, path: req.url, error: e });
      if (code === 413) res.setHeader('connection', 'close');
      const message = e instanceof Error ? e.message : 'internal error';
      res.writeHead(code); res.end(JSON.stringify(code === 426 ? { error: message, text: message } : { error: message }));
    }
  };
}

export function startupFailureJson(error: unknown) {
  return JSON.stringify({ ready: false, error: error instanceof Error ? error.message : String(error) });
}

function reportStartupFailure(error: unknown, server?: http.Server) {
  console.log(startupFailureJson(error));
  writeLog('error', 'CoAgent broker refused to start', { error });
  server?.close();
  process.exitCode = error instanceof LeaseHeldError ? 0 : 1;
}

class LeaseHeldError extends Error { }
const pidAlive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const parentPid = (pid: number): number | null => {
  try {
    const match = /^PPid:\s+(\d+)$/m.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'));
    return match ? Number(match[1]) : null;
  } catch { return null; }
};
const processStartTicks = (pid: number): string | null => {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/); // starts at proc field 3
    return fields[19] ?? null; // field 22: process start time since boot
  } catch { return null; }
};

interface ProcessLock { release(): void; }
interface LockRecord { pid?: number; parentPid?: number; startTicks?: string | null; instance?: string; }
function quarantineStaleLock(file: string, observed: string, instance: string): boolean {
  const stale = `${file}.stale.${instance}.${crypto.randomBytes(6).toString('hex')}`;
  try { fs.renameSync(file, stale); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  try {
    if (fs.readFileSync(stale, 'utf8') !== observed) {
      try { fs.renameSync(stale, file); } catch { /* another starter created the authoritative lock */ }
      return false;
    }
    fs.rmSync(stale);
    return true;
  } catch (error) {
    try { fs.rmSync(stale, { force: true }); } catch { /* preserve original error */ }
    throw error;
  }
}
/** Serializes startup before Store can migrate/open WAL, and also identifies an owner orphaned by its host. */
export async function acquireProcessLock(file: string, instance: string): Promise<ProcessLock> {
  const mine = JSON.stringify({ pid: process.pid, parentPid: process.ppid, startTicks: processStartTicks(process.pid), instance });
  const deadline = Date.now() + 4_000;
  while (true) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      fs.writeFileSync(fd, mine); fs.closeSync(fd);
      let held = true;
      return { release: () => {
        if (!held) return;
        held = false;
        try { if (fs.readFileSync(file, 'utf8') === mine) fs.rmSync(file); } catch { /* stale/already removed */ }
      } };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let holder: LockRecord | null = null;
      let observed = '';
      try { observed = fs.readFileSync(file, 'utf8'); holder = JSON.parse(observed) as LockRecord; } catch {
        if (Date.now() >= deadline) throw new LeaseHeldError('database startup lock is busy');
        await sleep(50); continue;
      }
      const pid = Number(holder?.pid);
      const sameProcess = holder?.startTicks == null || holder.startTicks === processStartTicks(pid);
      if (!Number.isSafeInteger(pid) || !pidAlive(pid) || !sameProcess) {
        quarantineStaleLock(file, observed, instance);
        continue;
      }
      const currentParent = parentPid(pid);
      if (currentParent !== null && currentParent !== Number(holder?.parentPid)) {
        writeLog('warn', 'retiring broker orphaned by its CloudCLI host', { pid, previousParent: holder?.parentPid, currentParent });
        try { process.kill(pid, 'SIGTERM'); } catch { /* exited meanwhile */ }
        if (Date.now() < deadline) { await sleep(50); continue; }
      }
      throw new LeaseHeldError(`database lease held by live broker pid ${pid} (${holder?.instance ?? 'starting'}); this respawn is excluded`);
    }
  }
}

interface RuntimeInfo { pid?: number; parentPid?: number; instance?: string; startTicks?: string | null; lockVersion?: number; }
function processRunsScript(pid: number, script: string) {
  try {
    const args = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
    return args.some((arg) => path.isAbsolute(arg) && path.resolve(arg) === path.resolve(script));
  } catch { return false; }
}
function removeOwnedRuntime(instance: string) {
  try {
    const runtime = JSON.parse(fs.readFileSync(RUNTIME_FILE, 'utf8')) as RuntimeInfo;
    if (runtime.pid === process.pid && runtime.instance === instance) fs.rmSync(RUNTIME_FILE);
  } catch { /* missing, corrupt, or already replaced */ }
}
async function excludeLiveLegacyRuntime(script: string) {
  let runtime: RuntimeInfo | null = null;
  try { runtime = JSON.parse(fs.readFileSync(RUNTIME_FILE, 'utf8')) as RuntimeInfo; } catch { return; }
  if (runtime.lockVersion === 1) return; // lock-era owners are serialized by coagent.db.lock
  const pid = Number(runtime?.pid);
  if (!Number.isSafeInteger(pid) || pid === process.pid || !pidAlive(pid)) return;
  const currentStart = processStartTicks(pid);
  if (runtime.startTicks != null ? runtime.startTicks !== currentStart : !processRunsScript(pid, script)) return;
  throw new LeaseHeldError(`runtime belongs to live legacy broker pid ${pid}; this respawn is excluded before migration`);
}

export async function start() {
  secureDataPaths();
  const here = path.dirname(fileURLToPath(import.meta.url));
  const pluginRoot = path.resolve(here, '..');
  const shimPath = path.join(pluginRoot, 'dist', 'mcp-shim.js');
  const instance = crypto.randomUUID();
  const processLock = await acquireProcessLock(`${DB_FILE}.lock`, instance);
  process.once('exit', processLock.release);
  await excludeLiveLegacyRuntime(fileURLToPath(import.meta.url)).catch((error) => { processLock.release(); throw error; });
  const startupLease = acquireLeaseBeforeMigration(DB_FILE, instance, process.pid, DB_LEASE_MS, pidAlive);
  if (!startupLease.acquired) {
    processLock.release();
    throw new LeaseHeldError(`database lease held by live broker pid ${startupLease.pid} (${startupLease.owner}); this respawn is excluded`);
  }
  const store = new Store(DB_FILE);
  const lease = store.acquireLease(instance, process.pid, DB_LEASE_MS, pidAlive);
  if (!lease.acquired) {
    store.close();
    processLock.release();
    throw new LeaseHeldError(`database lease held by live broker pid ${lease.pid} (${lease.owner}); this respawn is excluded`);
  }
  // Recovery can query several CloudCLI sessions and outlast one lease period, so heartbeat before serving too.
  const leaseHeartbeat = setInterval(() => {
    try {
      if (store.renewLease(DB_LEASE_MS)) return;
      writeLog('error', 'database lease lost; broker is stopping', { instance });
      removeOwnedRuntime(instance);
      process.exit(0);
    } catch (error) {
      // A brief SQLite writer overlap is not evidence that ownership changed; the next heartbeat retries.
      writeLog('warn', 'database lease heartbeat delayed', { instance, error });
    }
  }, 3000);
  leaseHeartbeat.unref();
  const originalParent = process.ppid;
  const parentWatch = setInterval(() => {
    if (process.ppid === originalParent) return;
    writeLog('warn', 'CloudCLI host parent disappeared; broker is stopping', { instance, originalParent, currentParent: process.ppid });
    try { store.releaseLease(); } catch { /* lease already lost */ }
    removeOwnedRuntime(instance);
    processLock.release();
    process.exit(0);
  }, 500);
  parentWatch.unref();
  const cloudcli = new HttpCloudCli();
  let registration: Record<string, string> = {};
  const broker = new Broker({ store, cloudcli, git: Git, prompts: filePrompts(path.join(pluginRoot, 'prompts')), log: brokerLog, setupInfo: () => registration });
  // Recovery completes before the port opens, so no request or timer can observe half-recovered state.
  await broker.recover().then((r) => {
    if (r.interrupted.length || r.detached.length || r.requeued.length) {
      writeLog('info', 'startup recovery', { interrupted: r.interrupted, detached: r.detached, requeued: r.requeued });
    }
  }, (e) => writeLog('error', 'startup recovery failed', { error: e }));
  const token = crypto.randomBytes(24).toString('hex');
  const server = http.createServer(createHandler({
    broker, store, cloudcli, token, dbFile: DB_FILE, registration: () => registration,
    register: async (action) => (registration = action === 'unregister' ? await unregister() : await ensureRegistered(shimPath)),
  }));
  server.once('error', (e) => reportStartupFailure(e, server));
  server.listen(0, '127.0.0.1', () => {
    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('no port');
      fs.writeFileSync(RUNTIME_FILE, JSON.stringify({ port: addr.port, token, pid: process.pid, instance,
        parentPid: originalParent, startTicks: processStartTicks(process.pid), lockVersion: 1, protocol: PROTOCOL_VERSION }), { mode: 0o600 });
      fs.chmodSync(RUNTIME_FILE, 0o600);
      console.log(JSON.stringify({ ready: true, port: addr.port }));
      writeLog('info', 'broker listening', { port: addr.port, instance });
      if (store.getJson('autoRegister', true)) {
        ensureRegistered(shimPath).then((r) => { registration = r; writeLog('info', 'MCP and skill registration complete', { registration: r }); },
          (e) => writeLog('error', 'MCP and skill registration failed', { error: e }));
      } else registration = Object.fromEntries(registrationKeys().map((key) => [key, 'auto-register disabled']));
      setInterval(() => { void broker.tick(); }, 3000).unref();
    } catch (e) { reportStartupFailure(e, server); }
  });
  const shutdown = () => {
    clearInterval(leaseHeartbeat);
    clearInterval(parentWatch);
    try { store.releaseLease(); } catch { /* best-effort shutdown */ }
    processLock.release();
    removeOwnedRuntime(instance);
    process.exit(0);
  };
  process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
  return server;
}

if (!process.env.VITEST) {
  void start().catch((e) => reportStartupFailure(e));
}

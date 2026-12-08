import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';

export type FakeProvider = 'claude' | 'codex' | 'antigravity';

export interface FakeSession {
  appId: string;
  providerId: string;
  provider: FakeProvider;
  projectPath: string;
  processing: boolean;
  turns: number;
  agentId: string | null;
}

export interface FakeTurn {
  session: FakeSession;
  message: string;
  request: Record<string, unknown>;
  emit: (value: Record<string, unknown>) => void;
}

export interface CallShimOptions {
  onElicit?: (params: Record<string, unknown>) => Promise<{ action: 'accept' | 'decline' | 'cancel'; content?: Record<string, unknown> }>;
  onProgress?: (progress: { progress: number; total?: number; message?: string }) => void;
}

export class FakeTurnError extends Error { }

type TurnHandler = (turn: FakeTurn, host: FakeCloudCli) => Promise<void>;

const textOf = (result: { content: unknown }) => ((Array.isArray(result.content) ? result.content : []) as Record<string, unknown>[])
  .filter((part): part is { type: 'text'; text: string } => part.type === 'text' && typeof part.text === 'string')
  .map((part) => part.text).join('\n');

/** A hermetic subset of CloudCLI's Agent API, backed by real shim processes. */
export class FakeCloudCli {
  readonly apiKey = 'ck_e2e_test_key';
  readonly sessions = new Map<string, FakeSession>();
  readonly turns: FakeTurn[] = [];
  /** A non-zero value would mean the scripted agent saw concurrent turns for one session. */
  overlappingTurns = 0;
  private server: http.Server;
  private nextSession = 1;
  private busy = 0;
  private activeSessions = new Set<string>();
  private shimClients = new Map<Client, StdioClientTransport>();

  constructor(
    readonly home: string,
    readonly dataDir: string,
    readonly shimPath: string,
    private onTurn: TurnHandler,
  ) {
    const cloudDir = path.join(home, '.cloudcli');
    fs.mkdirSync(cloudDir, { recursive: true });
    const db = new DatabaseSync(path.join(cloudDir, 'auth.db'));
    db.exec(`
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY,
        provider_session_id TEXT,
        provider TEXT NOT NULL,
        project_path TEXT NOT NULL
      );
      CREATE TABLE superseded_provider_sessions (provider_session_id TEXT PRIMARY KEY, session_id TEXT NOT NULL);
    `);
    db.close();
    this.server = http.createServer((req, res) => void this.route(req, res));
  }

  get port() {
    const address = this.server.address();
    if (!address || typeof address === 'string') throw new Error('fake CloudCLI is not listening');
    return address.port;
  }

  async start() {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', resolve);
    });
    fs.writeFileSync(path.join(this.home, '.cloudcli', 'local-server.json'), JSON.stringify({ host: '127.0.0.1', port: this.port }));
  }

  async close() {
    await Promise.allSettled([...this.shimClients].map(async ([client, transport]) => {
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
    }));
    this.shimClients.clear();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  busyNext(count = 1) { this.busy += count; }

  createManagedSession(projectPath: string, provider: FakeProvider = 'claude') {
    return this.createSession(provider, projectPath);
  }

  findSession(id: string) {
    return this.sessions.get(id) ?? [...this.sessions.values()].find((session) => session.providerId === id) ?? null;
  }

  async callShim(session: FakeSession, name: string, args: Record<string, unknown>, options: CallShimOptions = {}) {
    const env: Record<string, string> = {
      HOME: this.home,
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      NODE_ENV: 'test',
      COAGENT_DATA_DIR: this.dataDir,
    };
    if (session.provider === 'claude') {
      env.CLAUDE_CODE_SESSION_ID = session.providerId;
      env.CLAUDE_PROJECT_DIR = session.projectPath;
    }
    const transport = new StdioClientTransport({
      command: process.execPath, args: [this.shimPath], cwd: session.projectPath, env, stderr: 'pipe',
    });
    const client = new Client({ name: 'fake-cloudcli', version: '1.0.0' }, { capabilities: options.onElicit ? { elicitation: {} } : {} });
    if (options.onElicit) {
      client.setRequestHandler(ElicitRequestSchema, async (req) => options.onElicit!(req.params as Record<string, unknown>));
    }
    this.shimClients.set(client, transport);
    try {
      await client.connect(transport);
      const meta = session.provider === 'codex'
        ? { 'x-codex-turn-metadata': { thread_id: session.providerId, cwd: session.projectPath } }
        : session.provider === 'antigravity'
          ? { 'antigravity.google/conversation_id': session.providerId }
          : undefined;
      const result = await client.callTool(
        { name, arguments: args, ...(meta ? { _meta: meta } : {}) },
        undefined,
        options.onProgress ? { onprogress: (progress) => options.onProgress!(progress as { progress: number; total?: number; message?: string }) } : undefined,
      );
      const text = textOf(result as { content: unknown });
      if ('isError' in result && result.isError) throw new Error(`${name} failed: ${text}`);
      return text;
    } finally {
      await client.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
      this.shimClients.delete(client);
    }
  }

  /** Used only by the process-lifecycle tests, where the SDK's child handle is intentionally not available. */
  static killGroup(pid: number, signal: NodeJS.Signals) {
    try { process.kill(-pid, signal); } catch {
      try { process.kill(pid, signal); } catch { /* already dead */ }
    }
  }

  private createSession(provider: FakeProvider, projectPath: string) {
    const n = this.nextSession++;
    const session: FakeSession = {
      appId: `app-e2e-${n}`, providerId: `${provider}-e2e-${n}`, provider, projectPath,
      processing: false, turns: 0, agentId: null,
    };
    this.sessions.set(session.appId, session);
    const db = new DatabaseSync(path.join(this.home, '.cloudcli', 'auth.db'));
    db.prepare('INSERT INTO sessions (session_id, provider_session_id, provider, project_path) VALUES (?,?,?,?)')
      .run(session.appId, session.providerId, provider, projectPath);
    db.close();
    return session;
  }

  private async body(req: http.IncomingMessage) {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> : {};
  }

  private event(res: http.ServerResponse, value: Record<string, unknown>) {
    res.write(`data: ${JSON.stringify(value)}\n\n`);
  }

  private async route(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.headers['x-api-key'] !== this.apiKey) { res.writeHead(401).end('bad key'); return; }
    if (req.method === 'GET' && url.pathname === '/api/agent/capabilities') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ sessionStatus: true, childSessions: true }));
      return;
    }
    const status = url.pathname.match(/^\/api\/agent\/sessions\/([^/]+)$/);
    if (req.method === 'GET' && status) {
      const session = this.findSession(decodeURIComponent(status[1]));
      res.setHeader('content-type', 'application/json');
      if (!session) { res.writeHead(404).end('{}'); return; }
      res.end(JSON.stringify({ processing: session.processing }));
      return;
    }
    if (req.method !== 'POST' || url.pathname !== '/api/agent') { res.writeHead(404).end('not found'); return; }
    const input = await this.body(req);
    if (!input.projectPath || !input.provider || !input.message) { res.writeHead(400).end('invalid request'); return; }
    const provider: FakeProvider = input.provider === 'codex'
      ? 'codex'
      : input.provider === 'antigravity'
        ? 'antigravity'
        : 'claude';
    const continuation = typeof input.sessionId === 'string';
    const session = continuation ? this.findSession(String(input.sessionId)) : this.createSession(provider, String(input.projectPath));
    if (!session) { res.writeHead(404).end('unknown session'); return; }
    // This is CloudCLI's continuation contract: a session can run only one turn at a time.
    if (continuation && session.processing) { res.writeHead(409).end('session is already processing'); return; }
    // Explicit busy injection models a host rejecting a continuation; a new session is never rejected by this hook.
    if (continuation && this.busy > 0) { this.busy--; res.writeHead(409).end('busy'); return; }
    if (this.activeSessions.has(session.appId)) this.overlappingTurns++;
    this.activeSessions.add(session.appId);
    session.processing = true;
    session.turns++;
    const message = String(input.message);
    const foundAgent = message.match(/^# coagent [\w-]+·([\w-]+)/)?.[1]
      ?? message.match(/agent id:\s*([\w-]+)/i)?.[1];
    if (foundAgent) session.agentId = foundAgent;
    const turn: FakeTurn = { session, message, request: input, emit: (value) => this.event(res, value) };
    this.turns.push(turn);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    this.event(res, { type: 'session-id', sessionId: session.appId });
    this.event(res, { kind: 'status', message: 'turn started' });
    try {
      await this.onTurn(turn, this);
      this.event(res, { kind: 'complete', exitCode: 0, success: true, aborted: false });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.event(res, { kind: 'error', content: message });
      this.event(res, { kind: 'complete', exitCode: 1, success: false, aborted: false });
    } finally {
      session.processing = false;
      this.activeSessions.delete(session.appId);
      res.end();
    }
  }
}

/** Spawn a child in its own process group and capture its line-oriented stdout. */
export function spawnGrouped(command: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
  return spawn(command, args, { ...options, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
}

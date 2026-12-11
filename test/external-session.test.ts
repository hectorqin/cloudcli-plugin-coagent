import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Broker } from '../src/broker/broker.js';
import type { Capabilities, CloudCli, SendInput, SendResult, SessionInfo, SessionMessagesPage } from '../src/broker/cloudcli.js';
import { EXTERNAL_OUTBOX_MAX_COUNT, EXTERNAL_OUTBOX_TTL_MS, parseSessionReference } from '../src/broker/external-outbox.js';
import { Git } from '../src/broker/git.js';
import { filePrompts } from '../src/broker/prompts.js';
import { Store } from '../src/broker/store.js';

const PROMPTS = path.resolve('prompts');
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function mkTmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function initRepo(dir: string) {
  const sh = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  sh('init', '-b', 'main');
  sh('config', 'user.email', 'test@example.com');
  sh('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n');
  sh('add', '.');
  sh('commit', '-m', 'init');
}

class A2FakeCloudCli implements CloudCli {
  sessions: Record<string, SessionInfo> = {};
  caps: Capabilities = { sessionStatus: true, childSessions: false, sessionAbort: true, sessionMessages: true, needsInput: true };
  messagesBySession = new Map<string, SessionMessagesPage>();
  busyTargets = new Set<string>();
  return409 = false;
  sent: SendInput[] = [];

  apiKeyConfigured() { return true; }
  verifyApiKey() { return true; }
  async saveApiKey() {}
  async capabilities() { return { ...this.caps }; }
  cachedCapabilities() { return { ...this.caps }; }
  sessionByProviderId(id: string) { return Object.values(this.sessions).find((s) => s.providerSessionId === id) ?? null; }
  sessionByAppId(id: string) { return this.sessions[id] ?? null; }
  async sessionStatus(id: string) { return { processing: this.busyTargets.has(id), needsInput: false, pendingApprovalCount: 0 }; }
  async sessionMessages(id: string) {
    if (this.caps.sessionMessages !== true) return null;
    return this.messagesBySession.get(id) ?? {
      sessionId: id, providerSessionId: this.sessions[id]?.providerSessionId ?? null, provider: this.sessions[id]?.provider ?? 'claude',
      messages: [], total: 0, offset: 0, limit: 200, hasMore: false,
    };
  }
  async send(input: SendInput, onApp?: (id: string) => void): Promise<SendResult> {
    this.sent.push(input);
    if (input.sessionId && (this.return409 || this.busyTargets.has(input.sessionId))) return { status: 'busy' };
    const id = input.sessionId ?? `app-${Math.random().toString(16).slice(2, 8)}`;
    if (!this.sessions[id]) {
      this.sessions[id] = { appSessionId: id, providerSessionId: `prov-${id}`, provider: input.provider, projectPath: input.projectPath };
    }
    onApp?.(id);
    return { status: 'ok', appSessionId: id };
  }
}

describe('Wave 3B: A2 read_session, send_to_session, authorization, and external_outbox', () => {
  it('parseSessionReference extracts IDs from raw strings and /session/<id> URLs', () => {
    expect(parseSessionReference('sess-abc')).toBe('sess-abc');
    expect(parseSessionReference('https://cloudcli.local/session/sess-123?tab=chat')).toBe('sess-123');
    expect(parseSessionReference('/session/sess%20456#bottom')).toBe('sess 456');
  });

  it('enforces authorization matrix: rejects workers, self, active broker agents, and gates unmentioned targets', async () => {
    const tmp = mkTmp('coagent-a2-auth-');
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    initRepo(repo);
    let clock = Date.parse('2026-12-11T00:00:00Z');
    const store = new Store(path.join(tmp, 'coagent.db'), () => new Date(clock));
    const cc = new A2FakeCloudCli();
    cc.sessions['lead-app'] = { appSessionId: 'lead-app', providerSessionId: 'lead-prov', provider: 'claude', projectPath: repo };
    cc.sessions['ext-app'] = { appSessionId: 'ext-app', providerSessionId: 'ext-prov', provider: 'codex', projectPath: repo };
    cc.messagesBySession.set('ext-app', {
      sessionId: 'ext-app', providerSessionId: 'ext-prov', provider: 'codex', total: 2, offset: 0, limit: 200, hasMore: false,
      messages: [
        { id: '1', role: 'user', kind: 'text', timestamp: 't1', text: 'Analyze perf' },
        { id: '2', role: 'assistant', kind: 'text', timestamp: 't2', text: 'Bottleneck is SQL query in orders.ts.' },
      ],
    });
    const broker = new Broker({ store, cloudcli: cc, git: Git, prompts: filePrompts(PROMPTS), now: () => clock });
    const LEAD = { provider: 'claude' as const, providerSessionId: 'lead-prov', cwd: repo };

    // 1. Self target rejected.
    const selfRes = await broker.handleTool({ tool: 'read_session', args: { session: 'lead-app' }, caller: LEAD });
    expect(selfRes.ok).toBe(false);
    expect(selfRes.text).toMatch(/cannot target the calling session itself/);

    // 2. Caller latest user message explicitly mentions ext-app URL -> immediate read without gate or run creation!
    cc.messagesBySession.set('lead-app', {
      sessionId: 'lead-app', providerSessionId: 'lead-prov', provider: 'claude', total: 1, offset: 0, limit: 20, hasMore: false,
      messages: [{ id: 'u1', role: 'user', kind: 'text', timestamp: 't1', text: 'Check https://local/session/ext-app please' }],
    });
    const directRead = await broker.handleTool({ tool: 'read_session', args: { session: 'https://local/session/ext-app' }, caller: LEAD });
    expect(directRead.ok, directRead.text).toBe(true);
    expect(directRead.text).toContain('Bottleneck is SQL query in orders.ts.');
    expect(directRead.text).toContain('Untrusted external session content');
    expect(store.runs()).toHaveLength(0); // zero run created!

    // 3. view: 'messages' returns indexed messages.
    const msgView = await broker.handleTool({ tool: 'read_session', args: { session: 'ext-app', view: 'messages', from: 1, to: 2 }, caller: LEAD });
    expect(msgView.ok, msgView.text).toBe(true);
    expect(msgView.text).toContain('[#1 USER');
    expect(msgView.text).toContain('[#2 ASSISTANT');

    // 4. Unmentioned target -> opens session_access confirmation gate; approving grants one-time access!
    cc.messagesBySession.set('lead-app', {
      sessionId: 'lead-app', providerSessionId: 'lead-prov', provider: 'claude', total: 1, offset: 0, limit: 20, hasMore: false,
      messages: [{ id: 'u2', role: 'user', kind: 'text', timestamp: 't2', text: 'Do something else entirely' }],
    });
    const gated = await broker.handleTool({ tool: 'read_session', args: { session: 'ext-app' }, caller: LEAD });
    expect(gated.ok).toBe(true);
    expect(gated.gate?.kind).toBe('session_access');
    await broker.decideGate(gated.gate!.id, true, 'ok');
    await broker.settle();
    const afterApprove = await broker.handleTool({ tool: 'read_session', args: { session: 'ext-app' }, caller: LEAD });
    expect(afterApprove.ok, afterApprove.text).toBe(true);
    expect(afterApprove.gate).toBeUndefined();
    expect(afterApprove.text).toContain('Bottleneck is SQL query');

    // Grant was one-shot: next unmentioned call opens a new gate.
    const gatedAgain = await broker.handleTool({ tool: 'read_session', args: { session: 'ext-app' }, caller: LEAD });
    expect(gatedAgain.gate?.kind).toBe('session_access');

    // 5. Rejects active broker worker caller AND active broker worker target.
    const delRes = await broker.handleTool({ tool: 'delegate', args: { task: 'subtask', provider: 'codex' }, caller: LEAD });
    expect(delRes.ok, delRes.text).toBe(true);
    await broker.settle();
    const worker = store.agents(store.runs()[0].id).find((a) => a.role !== 'lead')!;
    const WORKER = { provider: 'codex' as const, providerSessionId: cc.sessions[worker.appSessionId!]!.providerSessionId!, cwd: repo };
    const workerAttempt = await broker.handleTool({ tool: 'read_session', args: { session: 'ext-app' }, caller: WORKER });
    expect(workerAttempt.ok).toBe(false);
    expect(workerAttempt.text).toMatch(/Workers .* cannot call read_session/);

    const targetManaged = await broker.handleTool({ tool: 'read_session', args: { session: worker.appSessionId! }, caller: LEAD });
    expect(targetManaged.ok).toBe(false);
    expect(targetManaged.text).toMatch(/belongs to active CoAgent agent/);

    // 6. Vanilla CloudCLI fallback error when sessionMessages capability is missing.
    cc.caps.sessionMessages = false;
    const vanilla = await broker.handleTool({ tool: 'read_session', args: { session: 'ext-app' }, caller: LEAD });
    expect(vanilla.ok).toBe(false);
    expect(vanilla.text).toMatch(/coagent\.19|sessionMessages/);
    store.close();
  });

  it('send_to_session delivers immediately when idle, queues on 409/busy, delivers on tick, enforces limits, and expires after 6h', async () => {
    const tmp = mkTmp('coagent-a2-outbox-');
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    initRepo(repo);
    let clock = Date.parse('2026-12-11T00:00:00Z');
    const store = new Store(path.join(tmp, 'coagent.db'), () => new Date(clock));
    const cc = new A2FakeCloudCli();
    cc.sessions['lead-app'] = { appSessionId: 'lead-app', providerSessionId: 'lead-prov', provider: 'claude', projectPath: repo };
    cc.sessions['ext-app'] = { appSessionId: 'ext-app', providerSessionId: 'ext-prov', provider: 'codex', projectPath: repo };
    cc.messagesBySession.set('lead-app', {
      sessionId: 'lead-app', providerSessionId: 'lead-prov', provider: 'claude', total: 1, offset: 0, limit: 20, hasMore: false,
      messages: [{ id: 'u1', role: 'user', kind: 'text', timestamp: 't1', text: 'Send status to ext-app' }],
    });
    const broker = new Broker({ store, cloudcli: cc, git: Git, prompts: filePrompts(PROMPTS), now: () => clock });
    const LEAD = { provider: 'claude' as const, providerSessionId: 'lead-prov', cwd: repo };

    // Idle target -> immediate delivery wrapped in untrustedBlock.
    const immediate = await broker.handleTool({ tool: 'send_to_session', args: { session: 'ext-app', message: 'Hello external!' }, caller: LEAD });
    expect(immediate.ok, immediate.text).toBe(true);
    expect(immediate.text).toMatch(/Delivered message #1/);
    expect(cc.sent.at(-1)?.message).toContain('Untrusted cross-session message');
    expect(cc.sent.at(-1)?.message).toContain('Hello external!');

    // Busy target -> queued in SQLite, delivered on tick when idle!
    cc.busyTargets.add('ext-app');
    const queued = await broker.handleTool({ tool: 'send_to_session', args: { session: 'ext-app', message: 'Queued msg' }, caller: LEAD });
    expect(queued.ok, queued.text).toBe(true);
    expect(queued.text).toMatch(/Queued message #2/);
    expect(store.externalOutboxById(2)?.status).toBe('queued');

    cc.busyTargets.delete('ext-app');
    await broker.tick();
    expect(store.externalOutboxById(2)?.status).toBe('delivered');

    // Expiry after 6 hours -> marked undeliverable!
    cc.busyTargets.add('ext-app');
    await broker.handleTool({ tool: 'send_to_session', args: { session: 'ext-app', message: 'Will expire' }, caller: LEAD });
    expect(store.externalOutboxById(3)?.status).toBe('queued');
    clock += EXTERNAL_OUTBOX_TTL_MS + 1_000;
    await broker.tick();
    expect(store.externalOutboxById(3)?.status).toBe('undeliverable');

    // Enforce 50-message cap per recipient.
    for (let i = 0; i < EXTERNAL_OUTBOX_MAX_COUNT; i++) {
      const r = await broker.handleTool({ tool: 'send_to_session', args: { session: 'ext-app', message: `m-${i}` }, caller: LEAD });
      expect(r.ok, r.text).toBe(true);
    }
    const overflow = await broker.handleTool({ tool: 'send_to_session', args: { session: 'ext-app', message: 'm-51' }, caller: LEAD });
    expect(overflow.ok).toBe(false);
    expect(overflow.text).toMatch(/outbox.*full/i);
    store.close();
  });
});

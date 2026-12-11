import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Broker } from '../src/broker/broker.js';
import type { Capabilities, CloudCli, SendInput, SendResult, SessionInfo, SessionMessagesPage } from '../src/broker/cloudcli.js';
import { Git } from '../src/broker/git.js';
import { packHandoffHistory } from '../src/broker/handoff-pack.js';
import { HANDOFF_MAX_BYTES } from '../src/broker/helpers.js';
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

class C3FakeCloudCli implements CloudCli {
  sessions: Record<string, SessionInfo> = {};
  caps: Capabilities = { sessionStatus: true, childSessions: false, sessionAbort: true, sessionMessages: true, needsInput: true };
  inFlight = new Map<string, { resolve: (r: SendResult) => void; onEvent?: (e: Record<string, unknown>) => void }>();
  abortedIds: string[] = [];
  needsInputIds = new Set<string>();
  messagesBySession = new Map<string, SessionMessagesPage>();
  failMessages = false;
  holdSessions = false;

  apiKeyConfigured() { return true; }
  verifyApiKey() { return true; }
  async saveApiKey() {}
  async capabilities() { return { ...this.caps }; }
  cachedCapabilities() { return { ...this.caps }; }
  sessionByProviderId(id: string) { return Object.values(this.sessions).find((s) => s.providerSessionId === id) ?? null; }
  sessionByAppId(id: string) { return this.sessions[id] ?? null; }

  async sessionStatus(sessionId: string) {
    return {
      processing: this.inFlight.has(sessionId),
      needsInput: this.needsInputIds.has(sessionId),
      pendingApprovalCount: this.needsInputIds.has(sessionId) ? 1 : 0,
    };
  }

  async abortSession(sessionId: string) {
    if (this.caps.sessionAbort !== true) return null;
    this.abortedIds.push(sessionId);
    const pending = this.inFlight.get(sessionId);
    if (!pending) return { aborted: false, wasProcessing: false };
    this.inFlight.delete(sessionId);
    pending.resolve({ status: 'aborted', appSessionId: sessionId });
    return { aborted: true, wasProcessing: true };
  }

  async sessionMessages(sessionId: string) {
    if (this.caps.sessionMessages !== true) return null;
    if (this.failMessages) throw new Error('simulated history failure');
    return this.messagesBySession.get(sessionId) ?? null;
  }

  async send(input: SendInput, onApp?: (id: string) => void, onEvent?: (e: Record<string, unknown>) => void): Promise<SendResult> {
    const id = input.sessionId ?? `app-${Math.random().toString(16).slice(2, 8)}`;
    if (!this.sessions[id]) {
      this.sessions[id] = { appSessionId: id, providerSessionId: `prov-${id}`, provider: input.provider, projectPath: input.projectPath };
    }
    onApp?.(id);
    if (this.holdSessions && id !== 'lead-app') {
      return new Promise<SendResult>((resolve) => {
        this.inFlight.set(id, { resolve, onEvent });
      });
    }
    return { status: 'ok', appSessionId: id };
  }
}

describe('Wave 3A: C3 quiet abort, C5b handoff history, and C6 needsInput', () => {
  it('packHandoffHistory anchors first user turn, keeps newest turns within budget, and notes omitted middle', () => {
    const messages = [
      { id: '1', role: 'user' as const, kind: 'text' as const, timestamp: 't1', text: 'Original goal: fix auth bug' },
      ...Array.from({ length: 15 }, (_, i) => ({
        id: String(i + 2),
        role: 'assistant' as const,
        kind: (i % 2 === 0 ? 'tool_summary' : 'text') as 'tool_summary' | 'text',
        timestamp: `t${i + 2}`,
        text: i % 2 === 0 ? `[edited src/file${i}.ts]` : `Middle analysis ${i}: ${'x'.repeat(600)}`,
      })),
      { id: '99', role: 'assistant' as const, kind: 'text' as const, timestamp: 't99', text: 'Final conclusion: tests pass after patching token check.' },
    ];
    const packed = packHandoffHistory(messages, 3_000)!;
    expect(Buffer.byteLength(packed, 'utf8')).toBeLessThanOrEqual(3_000 + 256);
    expect(packed).toContain('Original goal: fix auth bug');
    expect(packed).toContain('Final conclusion: tests pass');
    expect(packed).toContain('omitted');
    expect(packed).toContain('Untrusted prior session history');
  });

  it('quietly aborts a busy worker on end_agent without waking lead with spurious abort notice, and rejects abort on paused worker', async () => {
    const tmp = mkTmp('coagent-c3-abort-');
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    initRepo(repo);
    const store = new Store(path.join(tmp, 'coagent.db'));
    const cc = new C3FakeCloudCli();
    cc.sessions['lead-app'] = { appSessionId: 'lead-app', providerSessionId: 'lead-prov', provider: 'claude', projectPath: repo };
    const broker = new Broker({ store, cloudcli: cc, git: Git, prompts: filePrompts(PROMPTS) });
    const LEAD = { provider: 'claude' as const, providerSessionId: 'lead-prov', cwd: repo };

    await broker.handleTool({ tool: 'submit_plan', args: { plan: 'test abort' }, caller: LEAD });
    const run = store.runs()[0];
    await broker.decideGate(store.gates(run.id)[0].id, true, null);
    await broker.settle();

    // Spawn a busy worker (held in flight).
    cc.holdSessions = true;
    await broker.handleTool({ tool: 'spawn_agent', args: { role: 'helper', task: 'long work' }, caller: LEAD });
    const worker = store.agents(run.id).find((a) => a.role === 'helper')!;
    // Wait until its turn is in flight.
    for (let i = 0; i < 40 && !store.busy.has(worker.id); i++) await new Promise((r) => setTimeout(r, 10));
    expect(store.busy.has(worker.id)).toBe(true);

    // Lead calls end_agent (abort defaults to true) -> quietly aborts & ends!
    const endRes = await broker.handleTool({ tool: 'end_agent', args: { worker: worker.id }, caller: LEAD });
    expect(endRes.ok, endRes.text).toBe(true);
    expect(endRes.text).toMatch(/Aborted active turn and ended/);
    await broker.settle();
    expect(store.agent(worker.id)!.status).toBe('ended');
    expect(cc.abortedIds).toHaveLength(1);
    // Spurious "The user aborted ..." message must NOT be queued to lead.
    const spurious = store.messages(run.id).filter((m) => m.to === run.leadAgentId && m.body.includes('The user aborted'));
    expect(spurious).toHaveLength(0);

    // Paused worker refuses abortAgent without calling cloudcli.abortSession.
    cc.holdSessions = false;
    await broker.handleTool({ tool: 'spawn_agent', args: { role: 'helper', task: 'p' }, caller: LEAD });
    await broker.settle();
    const w2 = store.agents(run.id).find((a) => a.role === 'helper' && a.id !== worker.id)!;
    store.pauseAgent(w2.id, 'usage limit', new Date(Date.now() + 60_000).toISOString(), false, 'limit');
    await expect(broker.abortAgent(w2.id, null)).rejects.toThrow(/paused/);
    expect(cc.abortedIds).toHaveLength(1);
    store.close();
  });

  it('C5b embeds deterministic prior session history on handoff and falls back to C5a on failure', async () => {
    const tmp = mkTmp('coagent-c3-handoff-');
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    initRepo(repo);
    const store = new Store(path.join(tmp, 'coagent.db'));
    const cc = new C3FakeCloudCli();
    cc.sessions['lead-app'] = { appSessionId: 'lead-app', providerSessionId: 'lead-prov', provider: 'claude', projectPath: repo };
    const broker = new Broker({ store, cloudcli: cc, git: Git, prompts: filePrompts(PROMPTS) });
    const LEAD = { provider: 'claude' as const, providerSessionId: 'lead-prov', cwd: repo };

    await broker.handleTool({ tool: 'submit_plan', args: { plan: 'test handoff' }, caller: LEAD });
    const run = store.runs()[0];
    await broker.decideGate(store.gates(run.id)[0].id, true, null);
    await broker.settle();

    await broker.handleTool({ tool: 'spawn_agent', args: { role: 'helper', provider: 'claude', task: 'investigate bug' }, caller: LEAD });
    await broker.settle();
    const w1 = store.agents(run.id).find((a) => a.role === 'helper')!;
    cc.messagesBySession.set(w1.appSessionId!, {
      sessionId: w1.appSessionId!, providerSessionId: w1.providerSessionId, provider: 'claude',
      total: 3, offset: 0, limit: 200, hasMore: false,
      messages: [
        { id: '1', role: 'user', kind: 'text', timestamp: 't1', text: 'Investigate auth bug' },
        { id: '2', role: 'assistant', kind: 'tool_summary', timestamp: 't2', text: '[edited src/auth.ts]' },
        { id: '3', role: 'assistant', kind: 'text', timestamp: 't3', text: 'Found root cause in token parser.' },
      ],
    });
    const h1 = await broker.handleTool({ tool: 'handoff_agent', args: { worker: w1.id, provider: 'codex' }, caller: LEAD });
    expect(h1.ok, h1.text).toBe(true);
    await broker.settle();
    const w2 = store.agents(run.id).find((a) => a.id !== w1.id && a.role === 'helper')!;
    expect(w2.task).toContain('Prior session transcript summary');
    expect(w2.task).toContain('Found root cause in token parser.');
    expect(Buffer.byteLength(w2.task!, 'utf8')).toBeLessThanOrEqual(HANDOFF_MAX_BYTES);

    // Fallback to C5a when sessionMessages throws!
    cc.failMessages = true;
    await broker.handleTool({ tool: 'spawn_agent', args: { role: 'helper', provider: 'claude', task: 'fresh task' }, caller: LEAD });
    await broker.settle();
    const wFresh = store.agents(run.id).find((a) => a.task === 'fresh task')!;
    const h2 = await broker.handleTool({ tool: 'handoff_agent', args: { worker: wFresh.id, provider: 'codex' }, caller: LEAD });
    expect(h2.ok, h2.text).toBe(true);
    await broker.settle();
    const w3 = store.agents(run.id).find((a) => a.id !== w1.id && a.id !== w2.id && a.id !== wFresh.id && a.role === 'helper')!;
    expect(w3.task).not.toContain('Prior session transcript summary');
    expect(w3.task).toContain('fresh task');
    store.close();
  });

  it('C6 tracks needsInput via SSE/status poll, surfaces in state, and wakes wait_for_agents early', async () => {
    const tmp = mkTmp('coagent-c3-needs-');
    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    initRepo(repo);
    let clock = Date.parse('2026-12-11T00:00:00Z');
    const store = new Store(path.join(tmp, 'coagent.db'), () => new Date(clock));
    const cc = new C3FakeCloudCli();
    cc.sessions['lead-app'] = { appSessionId: 'lead-app', providerSessionId: 'lead-prov', provider: 'claude', projectPath: repo };
    const broker = new Broker({ store, cloudcli: cc, git: Git, prompts: filePrompts(PROMPTS), now: () => clock });
    const LEAD = { provider: 'claude' as const, providerSessionId: 'lead-prov', cwd: repo };

    await broker.handleTool({ tool: 'submit_plan', args: { plan: 'test needsInput' }, caller: LEAD });
    const run = store.runs()[0];
    await broker.decideGate(store.gates(run.id)[0].id, true, null);
    await broker.settle();

    cc.holdSessions = true;
    await broker.handleTool({ tool: 'spawn_agent', args: { role: 'helper', task: 'ask perm' }, caller: LEAD });
    const w = store.agents(run.id).find((a) => a.role === 'helper')!;
    for (let i = 0; i < 40 && !store.busy.has(w.id); i++) await new Promise((r) => setTimeout(r, 10));
    const sid = store.agent(w.id)!.appSessionId!;

    // Initially waiting -> pending: true.
    const w1 = await broker.handleTool({ tool: 'wait_for_agents', args: { agents: [w.id] }, caller: LEAD });
    expect(w1.pending).toBe(true);

    // Worker session enters needsInput state -> tick() detects it!
    cc.needsInputIds.add(sid);
    clock += 5_000;
    await broker.tick();
    const st = broker.state('lead-app', run.id);
    expect(st.current!.agents.find((a) => a.id === w.id)?.needsInput).toBe(true);
    expect(st.runs.find((r) => r.id === run.id)?.needsInputCount).toBe(1);

    // wait_for_agents returns early!
    const w2 = await broker.handleTool({ tool: 'wait_for_agents', args: { agents: [w.id] }, caller: LEAD });
    expect(w2.pending).toBeFalsy();
    expect(w2.text).toMatch(/Waiting for user approval in CloudCLI \(needs input\)/);

    // Cleanup in-flight turn before closing store.
    cc.inFlight.get(sid)?.resolve({ status: 'ok', appSessionId: sid });
    await broker.settle();
    store.close();
  });
});

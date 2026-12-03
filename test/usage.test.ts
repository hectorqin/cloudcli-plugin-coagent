import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HttpCloudCli } from '../src/broker/cloudcli.js';
import { Store } from '../src/broker/store.js';
import { extractUsage, mergeUsage, type TurnUsage } from '../src/broker/usage.js';
import { cardHtml, type ToolContext } from '../src/frontend/toolCards.js';
import {
  agentUsageShort, ctxText, drawerUsageHtml, fmtDuration, fmtTokens, laneUsageHtml, runUsageText,
} from '../src/frontend/usage.js';
import type { AgentDTO, AgentUsageDTO, RunDetailDTO, StateDTO } from '../src/shared/protocol.js';
import { antigravityBudget, antigravityContext, assistantText, CLAUDE_TURN, CODEX_TURN, claudeBudget, codexBudget, sseBody } from './fixtures/usage.js';

/** Runs one turn through the real SSE loop of HttpCloudCli.send against a canned /api/agent response. */
async function streamTurn(events: unknown[]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-usage-'));
  const cfg = path.join(dir, 'plugins.json'); // absent: the key comes from COAGENT_API_KEY
  const body = sseBody(events);
  // Split mid-event to exercise the SSE buffering.
  const chunks = [body.slice(0, 57), body.slice(57, 400), body.slice(400)].map((c) => new TextEncoder().encode(c));
  const fetchImpl = (async () => new Response(new ReadableStream({
    start(ctl) { for (const c of chunks) ctl.enqueue(c); ctl.close(); },
  }), { status: 200 })) as unknown as typeof fetch;
  const prev = process.env.COAGENT_API_KEY;
  process.env.COAGENT_API_KEY = 'ck_test';
  try {
    const cc = new HttpCloudCli({ pluginsConfigPath: cfg, localServerPath: path.join(dir, 'none.json'), fetchImpl });
    const seen: Record<string, unknown>[] = [];
    const res = await cc.send({ projectPath: '/x', provider: 'claude', message: 'hi' }, undefined, (e) => seen.push(e));
    return { res, seen };
  } finally {
    if (prev === undefined) delete process.env.COAGENT_API_KEY; else process.env.COAGENT_API_KEY = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const lastUsage = (events: Record<string, unknown>[]) =>
  events.map((e) => extractUsage(e)).filter((u) => u !== null).at(-1) ?? null;

describe('usage extraction from the SSE stream', () => {
  it('passes per-worker model, permissionMode and effort to /api/agent', async () => {
    let body: Record<string, unknown> = {};
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      return new Response(sseBody([{ type: 'session-id', sessionId: 'app-agy' }, { kind: 'complete', success: true }]));
    }) as unknown as typeof fetch;
    const previous = process.env.COAGENT_API_KEY;
    process.env.COAGENT_API_KEY = 'ck_test';
    try {
      const cc = new HttpCloudCli({ fetchImpl, localServerPath: '/missing' });
      await cc.send({ projectPath: '/x', provider: 'antigravity', message: 'hi', model: 'hydrogen',
        permissionMode: 'acceptEdits', effort: 'xhigh' });
      expect(body).toMatchObject({ provider: 'antigravity', model: 'hydrogen', permissionMode: 'acceptEdits', effort: 'xhigh' });
    } finally {
      if (previous === undefined) delete process.env.COAGENT_API_KEY; else process.env.COAGENT_API_KEY = previous;
    }
  });

  it('Claude: token_budget events are context snapshots; the last one describes the turn', async () => {
    const { res, seen } = await streamTurn(CLAUDE_TURN);
    expect(res).toEqual({ status: 'ok', appSessionId: 'app-claude' });
    expect(seen.filter((e) => e.text === 'token_budget')).toHaveLength(2);
    expect(lastUsage(seen)).toEqual({
      kind: 'context', contextTokens: 45_310, contextWindow: 200_000, inputTokens: 44_810, outputTokens: 500,
      cacheReadTokens: 40_000, cacheCreationTokens: 4_400,
    });
  });

  it('Codex: one per-turn bill; the 200000 default window and per-turn `used` are not taken as context', async () => {
    const { seen } = await streamTurn(CODEX_TURN);
    expect(lastUsage(seen)).toEqual({
      kind: 'turn', contextTokens: null, contextWindow: null, inputTokens: 15_000, outputTokens: 300,
      cacheReadTokens: null, cacheCreationTokens: null,
    });
  });

  it('Antigravity: its per-turn bill is summable like Codex', () => {
    expect(extractUsage(antigravityBudget(12_000, 700))).toEqual({
      kind: 'turn', contextTokens: null, contextWindow: null, inputTokens: 12_000, outputTokens: 700,
      cacheReadTokens: 10, cacheCreationTokens: 2,
    });
  });

  it('Antigravity: context snapshots around a bill update occupancy without replacing the summable bill', () => {
    const events = [antigravityContext(40_000, 1_048_576), antigravityBudget(12_000, 700),
      antigravityContext(45_000, 0)]; // missing ACP size still produces total=0, but is not a bill
    let merged: TurnUsage | null = null;
    for (const event of events) merged = mergeUsage(merged, extractUsage(event)!);
    expect(merged).toMatchObject({ kind: 'turn', contextTokens: 45_000, contextWindow: 1_048_576,
      inputTokens: 12_000, outputTokens: 700 });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-agy-usage-'));
    const store = new Store(path.join(dir, 'db.sqlite'));
    try {
      store.createRun('r', 'lead', '/x');
      store.createAgent({ id: 'lead', runId: 'r', role: 'lead', provider: 'antigravity', cwd: '/x', status: 'lead' });
      const turn = store.startTurn('lead', 'r');
      store.setTurnUsage(turn, merged!);
      store.finishTurn(turn, 'ok');
      expect(store.runUsage('r')).toMatchObject({ inputTokens: 12_000, outputTokens: 700 });
      expect(store.agentUsage('lead')).toMatchObject({ lastContextTokens: 45_000, contextWindow: 1_048_576 });
    } finally { store.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('mergeUsage defensively preserves a bill when a later turn-shaped event has no billing fields', () => {
    const bill = extractUsage(antigravityBudget(900, 50))!;
    expect(mergeUsage(bill, { kind: 'turn', contextTokens: 123, contextWindow: null, inputTokens: null,
      outputTokens: null, cacheReadTokens: null, cacheCreationTokens: null })).toMatchObject({
      kind: 'turn', inputTokens: 900, outputTokens: 50, contextTokens: 123,
    });
  });

  it('ignores other events, malformed budgets and unknown providers; falls back to the agent provider', () => {
    expect(extractUsage({ kind: 'text', role: 'assistant', content: 'x' })).toBeNull();
    expect(extractUsage({ kind: 'status', text: 'token_budget' })).toBeNull();
    expect(extractUsage({ ...claudeBudget(1, 1, 0), provider: 'opencode' })).toBeNull();
    const noProvider = { ...codexBudget(10, 2), provider: undefined };
    expect(extractUsage(noProvider)).toBeNull();
    expect(extractUsage(noProvider, 'codex')).toMatchObject({ kind: 'turn', inputTokens: 10 });
    const bad = claudeBudget(5, 5, 0);
    (bad.tokenBudget as Record<string, unknown>).used = 'lots';
    (bad.tokenBudget as Record<string, unknown>).total = 0;
    expect(extractUsage(bad)).toMatchObject({ contextTokens: null, contextWindow: null, inputTokens: 5 });
  });
});

const unknown: AgentUsageDTO = { turns: 0, totalMs: null, currentTurnMs: null, lastContextTokens: null, contextWindow: null, inputTokens: null, outputTokens: null };
const known: AgentUsageDTO = { turns: 3, totalMs: 250_000, currentTurnMs: null, lastContextTokens: 45_310, contextWindow: 200_000, inputTokens: 1_234_567, outputTokens: 4_500 };

describe('usage formatting', () => {
  it('formats tokens and durations, and shows — for unknown', () => {
    expect([fmtTokens(null), fmtTokens(0), fmtTokens(999), fmtTokens(4_500), fmtTokens(45_310), fmtTokens(1_234_567)])
      .toEqual(['—', '0', '999', '4.5k', '45k', '1.2M']);
    expect([fmtDuration(null), fmtDuration(42_900), fmtDuration(250_000), fmtDuration(3_720_000)]).toEqual(['—', '42s', '4m 10s', '1h 02m']);
    expect(ctxText(known)).toBe('ctx 45k/200k');
    expect(ctxText(unknown)).toBe('ctx —/—');
    expect(agentUsageShort(unknown)).toBe('0 turns · — · ctx —/—');
  });

  it('tab snippets and run text: known vs unknown, escaped', () => {
    expect(laneUsageHtml(known)).toContain('3 turns · 4m 10s · ctx 45k/200k');
    expect(laneUsageHtml(known)).toContain('title="3 turns · 4m 10s · ctx 45k/200k · in 1.2M · out 4.5k\n');
    // Context use is approximate (CloudCLI may fall back to a cumulative turn bill): every place says so.
    expect(laneUsageHtml(known)).toContain('Approximate');
    expect(drawerUsageHtml(known)).toContain('Approximate');
    expect(drawerUsageHtml(unknown)).toContain('0 turns · — · ctx —/— · in — · out —');
    expect(runUsageText({ turns: 5, totalMs: 61_000, inputTokens: null, outputTokens: 900 })).toBe('5 turns · 1m 01s · in — · out 900');
    expect(laneUsageHtml(undefined)).toBe('');
    expect(drawerUsageHtml(undefined)).toBe('');
  });
});

describe('usage on chat cards', () => {
  const agent = (id: string, usage: AgentUsageDTO, extra: Partial<AgentDTO> = {}): AgentDTO => ({
    id, runId: 'r', role: 'coder', provider: 'claude', providerSessionId: null, appSessionId: `app-${id}`, cwd: '/x', branch: null,
    worktreePath: null, status: 'idle', task: null, result: null, lastError: null, busy: false, activity: [], usage, ...extra,
  });
  const run: RunDetailDTO = {
    run: { id: 'r', leadAgentId: 'lead', projectPath: '/x', status: 'active', planStatus: 'approved', createdAt: '', usage: { turns: 0, totalMs: null, inputTokens: null, outputTokens: null } },
    agents: [
      agent('lead', unknown, { role: 'lead', status: 'lead' }),
      agent('coder-1', { ...known, currentTurnMs: 83_000 }, { busy: true, status: 'running' }),
      agent('reviewer-2', unknown, { provider: 'codex', status: 'starting' }),
    ],
    messages: [], events: [], gates: [],
  };
  const state = { setup: { apiKeyConfigured: true, registration: {}, autoRegister: true }, me: 'lead', current: run, runs: [] } as StateDTO;
  const ctx = (toolName: string, toolInput: unknown, result: string | null, status: ToolContext['status'] = 'running'): ToolContext => ({
    toolName: `mcp__coagent__${toolName}`, toolId: 't', toolInput, status, theme: 'dark', project: null, sessionId: 'app-lead',
    toolResult: result === null ? null : { content: [{ type: 'text', text: result }], isError: false },
  });

  it('wait_for_agents: elapsed time of the current turn and context use per worker; — when unknown', () => {
    const html = cardHtml(ctx('wait_for_agents', {}, null), state);
    expect(html).toContain('turn 1m 23s · ctx 45k/200k');
    expect(html).toContain('0 turns · — · ctx —/—');
  });

  it('spawn_agent: the spawned worker line carries its usage', () => {
    const html = cardHtml(ctx('spawn_agent', { role: 'coder', task: 't' }, 'Spawned coder-1 (role coder, provider claude) in /x', 'completed'), state);
    expect(html).toContain('turn 1m 23s · ctx 45k/200k');
  });
});

describe('aborted runs (real SSE sequence)', () => {
  it('a run a tab aborted after acceptance resolves as aborted, not ok or error', async () => {
    // agent.routes.ts:834/:1165-1167 and createCompleteMessage (shared/utils.ts:535-553).
    const { res, seen } = await streamTurn([
      { type: 'status', message: 'Agent started', projectPath: '/x' },
      { type: 'session-id', sessionId: 'app-claude' },
      assistantText('claude', 'working'),
      claudeBudget(12_000, 11_800, 200),
      { kind: 'complete', provider: 'claude', sessionId: 'app-claude', actualSessionId: 'app-claude', exitCode: 1, success: false, aborted: true },
      { type: 'status', message: 'Run aborted', aborted: true },
      { type: 'done' },
    ]);
    expect(res).toEqual({ status: 'aborted', appSessionId: 'app-claude' });
    expect(lastUsage(seen)).toMatchObject({ contextTokens: 12_000 });
  });

  it('a normal complete is still ok', async () => {
    expect((await streamTurn(CLAUDE_TURN)).res.status).toBe('ok');
  });
  it('run outcome: the terminal complete decides; only the error that ended the run is terminal', async () => {
    const sid = { type: 'session-id', sessionId: 'app-x' };
    const text = assistantText('codex', 'working');
    const ok = { kind: 'complete', exitCode: 0, success: true, provider: 'codex' };
    const failed = { kind: 'complete', exitCode: 1, success: false, provider: 'codex' };
    // An intermediate error no longer wins over a successful end.
    expect((await streamTurn([sid, { kind: 'error', content: 'HTTP 429' }, text, ok])).res).toEqual({ status: 'ok', appSessionId: 'app-x' });
    // The provider error right before a failing complete is the cause.
    expect((await streamTurn([sid, text, { kind: 'error', content: 'quota' }, { kind: 'status', text: 'token_budget' }, failed])).res)
      .toEqual({ status: 'error', error: 'quota', terminal: true });
    // An older error followed by more work is not the cause.
    expect((await streamTurn([sid, { kind: 'error', content: 'tool 429' }, text, failed])).res)
      .toEqual({ status: 'error', error: 'tool 429', terminal: false });
    expect((await streamTurn([sid, text, failed])).res).toEqual({ status: 'error', error: 'the run failed (exit code 1)', terminal: false });
    // The route's own failure event ends the stream: terminal.
    expect((await streamTurn([sid, text, { type: 'error', error: 'rate limit', message: 'Failed: rate limit' }])).res)
      .toEqual({ status: 'error', error: 'rate limit', terminal: true });
    // No complete (older hosts): terminal only when the error was the last thing sent.
    expect((await streamTurn([sid, text, { kind: 'error', content: 'x' }])).res).toEqual({ status: 'error', error: 'x', terminal: true });
    expect((await streamTurn([sid, { kind: 'error', content: 'x' }, text])).res).toEqual({ status: 'error', error: 'x', terminal: false });
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { call, executeDelegate, pollUntilDone, protocolMismatch, retryableConnectError, type Extra, type InlineServer } from '../src/shim/mcp-shim.js';
import type { Caller, ToolRequest } from '../src/shared/protocol.js';
import { PROTOCOL_VERSION } from '../src/shared/version.js';

const caller: Caller = { provider: 'claude', providerSessionId: 'session', cwd: '/repo' };
const roots: string[] = [];
const runtime = (content?: unknown) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-shim-retry-'));
  roots.push(root);
  const file = path.join(root, 'runtime.json');
  if (content !== undefined) fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
  return file;
};
const ok = () => new Response(JSON.stringify({ ok: true, text: 'worked' }), {
  status: 200, headers: { 'content-type': 'application/json' },
});
const connectError = (code = 'ECONNREFUSED') => Object.assign(new TypeError('fetch failed'), { cause: { code } });

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('shim broker restart retries', () => {
  it('re-reads a missing or invalid runtime file until the replacement broker appears', async () => {
    const file = runtime();
    let waits = 0;
    const fetchFn = vi.fn<typeof fetch>(async () => ok());
    const result = await call('read_inbox', {}, caller, {
      runtimeFile: file, retryLimitMs: 10_000, retryInitialMs: 1, retryMaxMs: 1, fetchFn,
      onRetry: () => {
        waits++;
        if (waits === 1) fs.writeFileSync(file, '{invalid');
        if (waits === 2) fs.writeFileSync(file, JSON.stringify({ port: 4321, token: 'new-token', protocol: 1, instance: 'new' }));
      },
    });
    expect(result).toMatchObject({ ok: true, text: 'worked' });
    expect(waits).toBe(2);
    expect(fetchFn).toHaveBeenCalledOnce();
    expect(fetchFn.mock.calls[0][0]).toBe('http://127.0.0.1:4321/mcp/tool');
  });

  it('retries connection establishment errors and stale credentials using fresh runtime data', async () => {
    const file = runtime({ port: 1111, token: 'old', protocol: 1, instance: 'old' });
    const seen: string[] = [];
    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const token = new Headers(init?.headers).get('x-coagent-token')!;
      seen.push(token);
      if (seen.length === 1) throw connectError();
      if (seen.length === 2) {
        fs.writeFileSync(file, JSON.stringify({ port: 2222, token: 'new', protocol: 1, instance: 'new' }));
        return new Response('stale', { status: 403 });
      }
      return ok();
    });
    const result = await call('read_inbox', {}, caller, {
      runtimeFile: file, retryLimitMs: 10_000, retryInitialMs: 1, retryMaxMs: 1, fetchFn,
    });
    expect(result.ok).toBe(true);
    expect(seen).toEqual(['old', 'old', 'new']);
    expect(fetchFn.mock.calls[2][0]).toBe('http://127.0.0.1:2222/mcp/tool');
  });

  it('does not retry protocol mismatches, broker errors, invalid responses, or possible post-connect loss', async () => {
    const mismatch = runtime({ port: 1234, token: 't', protocol: 99 });
    const fetchFn = vi.fn<typeof fetch>(async () => ok());
    expect((await call('read_inbox', {}, caller, { runtimeFile: mismatch, retryLimitMs: 10, fetchFn })).text)
      .toMatch(/protocol mismatch/i);
    expect(fetchFn).not.toHaveBeenCalled();

    const file = runtime({ port: 1234, token: 't', protocol: 1 });
    fetchFn.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'ordinary failure' })));
    expect((await call('read_inbox', {}, caller, { runtimeFile: file, retryLimitMs: 10, fetchFn })).text)
      .toBe('broker error: ordinary failure');
    fetchFn.mockResolvedValueOnce(new Response('not json'));
    expect((await call('read_inbox', {}, caller, { runtimeFile: file, retryLimitMs: 10, fetchFn })).text)
      .toMatch(/invalid response/i);
    fetchFn.mockRejectedValueOnce(connectError('UND_ERR_SOCKET'));
    expect((await call('read_inbox', {}, caller, { runtimeFile: file, retryLimitMs: 10, fetchFn })).text)
      .toMatch(/not retried because delivery may have begun/i);
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it('honours abort while backing off and explains a bounded final failure', async () => {
    const file = runtime();
    const controller = new AbortController();
    const pending = call('read_inbox', {}, caller, {
      runtimeFile: file, retryLimitMs: 1000, retryInitialMs: 1000, signal: controller.signal,
    });
    controller.abort();
    expect(await pending).toMatchObject({ ok: false, text: expect.stringMatching(/cancelled/i) });

    const failed = await call('read_inbox', {}, caller, {
      runtimeFile: file, retryLimitMs: 2, retryInitialMs: 1, retryMaxMs: 1,
    });
    expect(failed.text).toMatch(/after waiting .* s/i);
    expect(failed.text).toMatch(/enable the CoAgent plugin in CloudCLI/i);
    expect(failed.text).toMatch(/open the CoAgent tab to respawn the broker/i);
  });

  it('uses one monotonic progress sequence for retries and normal wait polling', async () => {
    const file = runtime({ port: 1234, token: 't', protocol: 1 });
    let attempt = 0;
    const fetchFn = vi.fn<typeof fetch>(async () => {
      attempt++;
      if (attempt === 1) throw connectError();
      if (attempt === 2) return new Response(JSON.stringify({
        ok: true, text: 'waiting', pending: true, progress: 'worker: running',
      }));
      return new Response(JSON.stringify({ ok: true, text: 'finished' }));
    });
    const notifications: { method: 'notifications/progress'; params: Record<string, unknown> }[] = [];
    const controller = new AbortController();
    const result = await pollUntilDone('wait_for_agents', {}, caller, {
      _meta: { progressToken: 'same-token' }, signal: controller.signal,
      sendNotification: async (notification) => { notifications.push(notification); },
    }, 100, controller.signal, undefined, {
      pollMs: 1,
      callOptions: { runtimeFile: file, retryLimitMs: 10_000, retryInitialMs: 1, retryMaxMs: 1, fetchFn },
    });

    expect(result).toMatchObject({ ok: true, text: 'finished' });
    expect(notifications.map((notification) => notification.params.progressToken)).toEqual(['same-token', 'same-token']);
    expect(notifications.map((notification) => notification.params.progress)).toEqual([1, 2]);
  });

  it('classifies only errors that prove connection was never established', () => {
    expect(retryableConnectError(connectError('ECONNREFUSED'))).toBe(true);
    expect(retryableConnectError(connectError('ENETUNREACH'))).toBe(true);
    expect(retryableConnectError(connectError('UND_ERR_SOCKET'))).toBe(false);
    expect(retryableConnectError(new TypeError('fetch failed'))).toBe(false);
  });
});

describe('delegate shim orchestration', () => {
  const json = (body: unknown) => new Response(JSON.stringify(body), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
  const makeServer = (elicitation = true, elicitResult?: unknown): { server: InlineServer; elicitInput: ReturnType<typeof vi.fn> } => {
    const elicitInput = vi.fn(async () => elicitResult ?? { action: 'accept', content: { decision: 'approve', comment: 'approved' } });
    return {
      elicitInput,
      server: {
        server: {
          getClientCapabilities: () => (elicitation ? { elicitation: {} } : {}),
          elicitInput: elicitInput as unknown as InlineServer['server']['elicitInput'],
        },
      },
    };
  };
  const makeExtra = (signal: AbortSignal, progressToken: unknown = 'tok') => {
    const notifications: { method: 'notifications/progress'; params: Record<string, unknown> }[] = [];
    const extra: Extra = {
      _meta: progressToken === undefined ? undefined : { progressToken },
      signal,
      sendNotification: async (notification) => { notifications.push(notification); },
    };
    return { extra, notifications };
  };

  it('keeps PROTOCOL_VERSION = 1 and stays compatible with legacy runtimes lacking protocol', async () => {
    expect(PROTOCOL_VERSION).toBe(1);
    expect(protocolMismatch(1)).toBeNull();
    expect(protocolMismatch(undefined)).toBeNull();
    const file = runtime({ port: 1234, token: 'legacy-tok' });
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      expect(new Headers(init?.headers).get('x-coagent-protocol')).toBe('1');
      return ok();
    });
    const res = await call('list_agents', {}, caller, { runtimeFile: file, retryLimitMs: 100, fetchFn });
    expect(res).toMatchObject({ ok: true, text: 'worked' });
  });

  it('injects a stable request_id across connection and response-loss retries and never forwards wait', async () => {
    const file = runtime({ port: 1234, token: 't', protocol: 1 });
    const seenRequests: ToolRequest[] = [];
    let attempt = 0;
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      seenRequests.push(JSON.parse(String(init?.body)) as ToolRequest);
      attempt++;
      if (attempt === 1) throw connectError('ECONNREFUSED');
      if (attempt === 2) throw connectError('UND_ERR_SOCKET');
      return json({
        ok: true,
        text: 'codex·helper-1 delegated (explicit provider). Track it at coagent://run/r-1.',
        delegation: {
          requestId: seenRequests[0].args.request_id,
          status: 'spawned',
          agentId: 'helper-1',
          role: 'helper',
          provider: 'codex',
          providerReason: 'explicit provider',
          writable: false,
          notify: 'each',
          tabUrl: 'coagent://run/r-1',
        },
      });
    });

    const controller = new AbortController();
    const { extra, notifications } = makeExtra(controller.signal);
    const { server } = makeServer();
    const res = await executeDelegate(server, { task: 'review file', provider: 'codex', wait: false }, caller, extra, undefined, {
      callOptions: { runtimeFile: file, retryLimitMs: 10_000, retryInitialMs: 1, retryMaxMs: 1, fetchFn },
    });

    expect(res.ok).toBe(true);
    expect(res.delegation?.agentId).toBe('helper-1');
    expect(seenRequests).toHaveLength(3);
    const ids = seenRequests.map((req) => req.args.request_id);
    expect(typeof ids[0]).toBe('string');
    expect(new Set(ids).size).toBe(1);
    expect(seenRequests.every((req) => !('wait' in req.args))).toBe(true);
    expect(notifications.some((n) => String(n.params.message).includes('helper-1') && String(n.params.message).includes('coagent://run/r-1'))).toBe(true);
  });

  it('emits tracking progress immediately and chains wait:true into wait_for_agents while preserving lead preface', async () => {
    const file = runtime({ port: 1234, token: 't', protocol: 1 });
    const calls: ToolRequest[] = [];
    let waitPolls = 0;
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      const req = JSON.parse(String(init?.body)) as ToolRequest;
      calls.push(req);
      if (req.tool === 'delegate') {
        return json({
          ok: true,
          text: '# Quick delegation session r-1\n\n---\n\ncodex·helper-9 delegated. Track it at coagent://run/r-1.',
          delegation: {
            requestId: req.args.request_id,
            status: 'spawned',
            agentId: 'helper-9',
            role: 'helper',
            provider: 'codex',
            providerReason: 'explicit provider',
            writable: false,
            notify: 'each',
            tabUrl: 'coagent://run/r-1',
          },
        });
      }
      if (req.tool === 'wait_for_agents') {
        waitPolls++;
        if (waitPolls === 1) return json({ ok: true, text: 'Waiting (all) for helper-9: working.', pending: true, progress: 'helper-9: working' });
        return json({ ok: true, text: '[coagent] codex·helper-9 completed (read-only): looks good.\n\nNo targeted worker is still working.\n\nWaited on: helper-9.' });
      }
      throw new Error(`unexpected tool ${req.tool}`);
    });

    const controller = new AbortController();
    const { extra, notifications } = makeExtra(controller.signal);
    const { server } = makeServer();
    const res = await executeDelegate(server, { task: 'inspect', provider: 'codex', wait: true }, caller, extra, undefined, {
      pollMs: 1,
      callOptions: { runtimeFile: file, retryLimitMs: 1000, fetchFn },
    });

    expect(res.ok).toBe(true);
    expect(res.text).toContain('# Quick delegation session r-1');
    expect(res.text).toContain('looks good.');
    expect(calls.map((c) => c.tool)).toEqual(['delegate', 'wait_for_agents', 'wait_for_agents']);
    expect(calls[1].args).toEqual({ agents: ['helper-9'] });
    expect(notifications[0].params.message).toContain('helper-9');
    expect(notifications[0].params.message).toContain('coagent://run/r-1');
  });

  it('handles Claude inline budget approval by re-querying the same request_id and chaining wait_for_agents', async () => {
    const file = runtime({ port: 1234, token: 't', protocol: 1 });
    const calls: ToolRequest[] = [];
    let approved = false;
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      const req = JSON.parse(String(init?.body)) as ToolRequest;
      calls.push(req);
      if (req.tool === 'delegate') {
        if (!approved) {
          return json({
            ok: true,
            text: `Delegation ${req.args.request_id} is budget_pending at gate #7.`,
            gate: { id: 7, kind: 'budget', title: 'Allow one delegation over budget?', body: 'Budget exceeded (120/100).' },
            delegation: {
              requestId: req.args.request_id, status: 'budget_pending', gateId: 7,
              role: 'helper', provider: 'codex', providerReason: 'explicit provider',
              writable: false, notify: 'each', tabUrl: 'coagent://run/r-2',
            },
          });
        }
        return json({
          ok: true,
          text: 'codex·helper-budget delegated (explicit provider). Track it at coagent://run/r-2.',
          delegation: {
            requestId: req.args.request_id, status: 'spawned', agentId: 'helper-budget', gateId: 7,
            role: 'helper', provider: 'codex', providerReason: 'explicit provider',
            writable: false, notify: 'each', tabUrl: 'coagent://run/r-2',
          },
        });
      }
      if (req.tool === 'gate_wait') return json({ ok: true, text: 'Waiting for the user to decide.', pending: true });
      if (req.tool === 'gate_decide') {
        approved = req.args.approve === true;
        return json({ ok: true, text: 'The user APPROVED delegation over budget (gate #7).' });
      }
      if (req.tool === 'wait_for_agents') {
        return json({ ok: true, text: 'Worker helper-budget finished.\n\nNo targeted worker is still working.\n\nWaited on: helper-budget.' });
      }
      throw new Error(`unexpected tool ${req.tool}`);
    });

    const controller = new AbortController();
    const { extra, notifications } = makeExtra(controller.signal);
    const { server, elicitInput } = makeServer(true, { action: 'accept', content: { decision: 'approve', comment: 'ok' } });
    const res = await executeDelegate(server, { task: 'budget task', provider: 'codex', wait: true }, caller, extra, undefined, {
      requestId: 'delegate-fixed-1',
      pollMs: 20,
      callOptions: { runtimeFile: file, retryLimitMs: 1000, fetchFn },
    });

    expect(elicitInput).toHaveBeenCalledOnce();
    expect(res.ok).toBe(true);
    expect(res.text).toContain('Worker helper-budget finished.');
    const delegateCalls = calls.filter((c) => c.tool === 'delegate');
    expect(delegateCalls).toHaveLength(2);
    expect(delegateCalls[0].args.request_id).toBe('delegate-fixed-1');
    expect(delegateCalls[1].args.request_id).toBe('delegate-fixed-1');
    expect(calls.some((c) => c.tool === 'wait_for_agents' && JSON.stringify(c.args) === JSON.stringify({ agents: ['helper-budget'] }))).toBe(true);
    expect(notifications.some((n) => String(n.params.message).includes('helper-budget') && String(n.params.message).includes('coagent://run/r-2'))).toBe(true);
  });

  it('returns clear messages on inline budget rejection or failed spawn without waiting', async () => {
    const file = runtime({ port: 1234, token: 't', protocol: 1 });
    for (const outcome of ['rejected', 'failed'] as const) {
      let decided = false;
      const calls: ToolRequest[] = [];
      const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
        const req = JSON.parse(String(init?.body)) as ToolRequest;
        calls.push(req);
        if (req.tool === 'delegate') {
          if (!decided) {
            return json({
              ok: true,
              text: `Delegation ${req.args.request_id} is budget_pending at gate #8.`,
              gate: { id: 8, kind: 'budget', title: 'Allow one delegation over budget?', body: 'Budget exceeded.' },
              delegation: {
                requestId: req.args.request_id, status: 'budget_pending', gateId: 8,
                role: 'helper', provider: 'codex', providerReason: 'explicit provider',
                writable: false, notify: 'each', tabUrl: 'coagent://run/r-3',
              },
            });
          }
          return json({
            ok: true,
            text: `Delegation ${req.args.request_id} is ${outcome}.`,
            delegation: {
              requestId: req.args.request_id, status: outcome, gateId: 8,
              role: 'helper', provider: 'codex', providerReason: 'explicit provider',
              writable: false, notify: 'each', tabUrl: 'coagent://run/r-3',
              error: outcome === 'rejected' ? 'over budget' : 'provider cap reached',
            },
          });
        }
        if (req.tool === 'gate_wait') return json({ ok: true, text: 'Waiting.', pending: true });
        if (req.tool === 'gate_decide') { decided = true; return json({ ok: true, text: 'Decided.' }); }
        throw new Error(`unexpected tool ${req.tool}`);
      });

      const controller = new AbortController();
      const { extra } = makeExtra(controller.signal);
      const { server } = makeServer(true, {
        action: 'accept',
        content: { decision: outcome === 'rejected' ? 'reject' : 'approve', comment: 'test' },
      });
      const res = await executeDelegate(server, { task: 'x', wait: true }, caller, extra, undefined, {
        requestId: `delegate-${outcome}`,
        pollMs: 20,
        callOptions: { runtimeFile: file, retryLimitMs: 1000, fetchFn },
      });
      expect(calls.some((c) => c.tool === 'wait_for_agents')).toBe(false);
      if (outcome === 'rejected') {
        expect(res.ok).toBe(true);
        expect(res.text).toMatch(/rejected.*over budget/i);
      } else {
        expect(res.ok).toBe(false);
        expect(res.text).toMatch(/failed to spawn.*provider cap reached/i);
      }
    }
  });

  it('returns the budget gate directly for non-inline clients (Codex/Antigravity) without blocking', async () => {
    const file = runtime({ port: 1234, token: 't', protocol: 1 });
    for (const provider of ['codex', 'antigravity'] as const) {
      const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
        const req = JSON.parse(String(init?.body)) as ToolRequest;
        expect(req.tool).toBe('delegate');
        return json({
          ok: true,
          text: `Delegation ${req.args.request_id} is budget_pending at gate #9.`,
          gate: { id: 9, kind: 'budget', title: 'Allow one delegation over budget?', body: 'Budget exceeded (200/100).' },
          delegation: {
            requestId: req.args.request_id, status: 'budget_pending', gateId: 9,
            role: 'helper', provider: 'claude', providerReason: 'explicit provider',
            writable: false, notify: 'each', tabUrl: 'coagent://run/r-4',
          },
        });
      });

      const controller = new AbortController();
      const { extra } = makeExtra(controller.signal);
      const { server, elicitInput } = makeServer(true);
      const nonInlineCaller: Caller = { provider, providerSessionId: `${provider}-s`, cwd: '/repo' };
      const res = await executeDelegate(server, { task: 'audit', provider: 'claude', wait: true }, nonInlineCaller, extra, undefined, {
        callOptions: { runtimeFile: file, retryLimitMs: 1000, fetchFn },
      });

      expect(elicitInput).not.toHaveBeenCalled();
      expect(fetchFn).toHaveBeenCalledOnce();
      expect(res.ok).toBe(true);
      expect(res.gate?.id).toBe(9);
      expect(res.text).toContain('gate #9');
      expect(res.text).toContain('coagent://run/r-4');
    }
  });

  it('keeps agentId, tabUrl, and non-cancellation warning on timeout, pause, and abort during wait:true', async () => {
    const file = runtime({ port: 1234, token: 't', protocol: 1 });
    const spawnedResponse = (requestId: unknown) => json({
      ok: true,
      text: 'codex·helper-wait delegated. Track it at coagent://run/r-5.',
      delegation: {
        requestId, status: 'spawned', agentId: 'helper-wait',
        role: 'helper', provider: 'codex', providerReason: 'explicit provider',
        writable: false, notify: 'each', tabUrl: 'coagent://run/r-5',
      },
    });

    // 1. Timeout (give_up)
    const timeoutFetch = vi.fn<typeof fetch>(async (_url, init) => {
      const req = JSON.parse(String(init?.body)) as ToolRequest;
      if (req.tool === 'delegate') return spawnedResponse(req.args.request_id);
      if (req.args.give_up) {
        return json({ ok: true, text: 'Stopped waiting after the time limit. Status: helper-wait: working.\n\nStill working: helper-wait.' });
      }
      return json({ ok: true, text: 'Waiting (all) for helper-wait: working.', pending: true, progress: 'helper-wait: working' });
    });
    const timeoutCtrl = new AbortController();
    const timeoutExtra = makeExtra(timeoutCtrl.signal);
    const timeoutRes = await executeDelegate(makeServer().server, { task: 'slow', wait: true }, caller, timeoutExtra.extra, undefined, {
      waitLimitMs: -1, pollMs: 1,
      callOptions: { runtimeFile: file, retryLimitMs: 1000, fetchFn: timeoutFetch },
    });
    expect(timeoutRes.text).toContain('helper-wait');
    expect(timeoutRes.text).toContain('coagent://run/r-5');
    expect(timeoutRes.text).toMatch(/still running in the background/i);
    expect(timeoutRes.text).toMatch(/does not cancel the background worker/i);

    // 2. Paused by provider limit
    const pausedFetch = vi.fn<typeof fetch>(async (_url, init) => {
      const req = JSON.parse(String(init?.body)) as ToolRequest;
      if (req.tool === 'delegate') return spawnedResponse(req.args.request_id);
      return json({ ok: true, text: 'No new messages.\n\nPaused by a provider limit (they resume automatically in their own session): helper-wait paused until 12:00 UTC.' });
    });
    const pausedCtrl = new AbortController();
    const pausedExtra = makeExtra(pausedCtrl.signal);
    const pausedRes = await executeDelegate(makeServer().server, { task: 'paused', wait: true }, caller, pausedExtra.extra, undefined, {
      pollMs: 1,
      callOptions: { runtimeFile: file, retryLimitMs: 1000, fetchFn: pausedFetch },
    });
    expect(pausedRes.text).toContain('helper-wait');
    expect(pausedRes.text).toContain('coagent://run/r-5');
    expect(pausedRes.text).toMatch(/still running in the background/i);

    // 3. Aborted by extra.signal while waiting
    const abortCtrl = new AbortController();
    const abortExtra = makeExtra(abortCtrl.signal);
    const abortFetch = vi.fn<typeof fetch>(async (_url, init) => {
      const req = JSON.parse(String(init?.body)) as ToolRequest;
      if (req.tool === 'delegate') return spawnedResponse(req.args.request_id);
      abortCtrl.abort();
      return json({ ok: true, text: 'Waiting (all) for helper-wait: working.', pending: true, progress: 'helper-wait: working' });
    });
    const abortRes = await executeDelegate(makeServer().server, { task: 'cancel wait', wait: true }, caller, abortExtra.extra, undefined, {
      pollMs: 1,
      callOptions: { runtimeFile: file, retryLimitMs: 1000, fetchFn: abortFetch },
    });
    expect(abortRes.ok).toBe(false);
    expect(abortRes.text).toContain('helper-wait');
    expect(abortRes.text).toContain('coagent://run/r-5');
    expect(abortRes.text).toMatch(/cancelling wait does not cancel the background worker/i);
    expect(abortRes.text).toMatch(/still running in the background/i);
    expect(abortExtra.notifications[0].params.message).toContain('helper-wait');
    expect(abortExtra.notifications[0].params.message).toContain('coagent://run/r-5');
  });
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { call, retryableConnectError } from '../src/shim/mcp-shim.js';
import type { Caller } from '../src/shared/protocol.js';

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
      runtimeFile: file, retryLimitMs: 100, retryInitialMs: 1, retryMaxMs: 1, fetchFn,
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
      runtimeFile: file, retryLimitMs: 100, retryInitialMs: 1, retryMaxMs: 1, fetchFn,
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
    expect(failed.text).toMatch(/open the CoAgent tab to respawn the broker/i);
  });

  it('classifies only errors that prove connection was never established', () => {
    expect(retryableConnectError(connectError('ECONNREFUSED'))).toBe(true);
    expect(retryableConnectError(connectError('ENETUNREACH'))).toBe(true);
    expect(retryableConnectError(connectError('UND_ERR_SOCKET'))).toBe(false);
    expect(retryableConnectError(new TypeError('fetch failed'))).toBe(false);
  });
});

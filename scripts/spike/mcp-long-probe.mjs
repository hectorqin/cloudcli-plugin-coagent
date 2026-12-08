#!/usr/bin/env node
// Stdio MCP server for the long-call spike: `wait_long` blocks for `seconds`, sending a progress notification every
// PROGRESS_MS when the client gave a progressToken. Logs the call's _meta, each progress sent, cancellation, and the end.
import fs from 'node:fs';
import readline from 'node:readline';

const LOG = process.argv[2];
const PROGRESS_MS = Number(process.argv[3] ?? 20_000);
const log = (obj) => LOG && fs.appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), ...obj }) + '\n');
const out = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const running = new Map();
log({ dir: 'probe-start', pid: process.pid });
process.on('exit', (code) => log({ dir: 'probe-exit', code }));
process.stdin.on('end', () => log({ dir: 'probe-stdin-closed' }));

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.method !== 'tools/call') log({ dir: 'probe<', method: msg.method, params: msg.params });
  if (msg.method === 'initialize') {
    out({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'long-probe', version: '0' } } });
  } else if (msg.method === 'tools/list') {
    out({ jsonrpc: '2.0', id: msg.id, result: { tools: [{
      name: 'wait_long',
      description: 'Waits for the given number of seconds, then returns the word WAITED. Call it when asked to wait.',
      inputSchema: { type: 'object', properties: { seconds: { type: 'number' } }, required: ['seconds'] },
    }] } });
  } else if (msg.method === 'tools/call') {
    const seconds = Number(msg.params?.arguments?.seconds ?? 60);
    const token = msg.params?._meta?.progressToken;
    const started = Date.now();
    log({ dir: 'call-start', id: msg.id, seconds, progressToken: token ?? null, meta: msg.params?._meta ?? null });
    let n = 0;
    const tick = token === undefined ? null : setInterval(() => {
      n += 1;
      out({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: n, message: `waited ${Math.round((Date.now() - started) / 1000)}s` } });
      log({ dir: 'progress-sent', n, elapsedS: Math.round((Date.now() - started) / 1000) });
    }, PROGRESS_MS);
    const done = setTimeout(() => {
      if (tick) clearInterval(tick);
      running.delete(msg.id);
      out({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `WAITED ${seconds}s` }] } });
      log({ dir: 'call-done', id: msg.id, elapsedS: Math.round((Date.now() - started) / 1000) });
    }, seconds * 1000);
    running.set(msg.id, { tick, done, started });
  } else if (msg.method === 'notifications/cancelled') {
    const r = running.get(msg.params?.requestId);
    log({ dir: 'call-cancelled', requestId: msg.params?.requestId, reason: msg.params?.reason ?? null, elapsedS: r ? Math.round((Date.now() - r.started) / 1000) : null });
    if (r) { clearInterval(r.tick); clearTimeout(r.done); running.delete(msg.params.requestId); }
  } else if (msg.id !== undefined) {
    out({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});

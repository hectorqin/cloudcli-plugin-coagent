#!/usr/bin/env node
// Spike: can an Antigravity (agy) session hold one MCP tool call open for a long time, as a CoAgent lead must while
// it blocks in wait_for_agents? Injects mcp-long-probe.mjs through session/new, asks agy to call wait_long once,
// auto-approves permission requests, and reports whether agy sent a progressToken, cancelled the call, or got the result.
// One agy session, one model turn.
//
// Usage: node scripts/spike/acp-long-call.mjs [--agy <path>] [--seconds 900] [--progress-ms 20000] [--timeout-seconds N] [--global [--trusted]] [--log <file.ndjson>]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => (a.startsWith('--') ? [...acc, [a.slice(2), all[i + 1]]] : acc), []));
const AGY = args.agy ?? 'agy';
const SECONDS = Number(args.seconds ?? 900);
const PROGRESS_MS = Number(args['progress-ms'] ?? 20_000);
/** Per-server tool-call timeout agy reads from mcp_config.json (`timeoutSeconds`); tried here on the ACP entry too. */
const TIMEOUT_SECONDS = args['timeout-seconds'] ? Number(args['timeout-seconds']) : null;
const CWD = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-long-ws-'));
const LOG = path.resolve(args.log ?? path.join(CWD, 'acp-long.ndjson'));
const PROBE_LOG = `${LOG}.probe`;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const t0 = Date.now();
const el = () => Math.round((Date.now() - t0) / 1000);
const log = (dir, obj) => fs.appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), el: el(), dir, ...obj }) + '\n');
const notes = [];

// --global: register the probe in agy's own mcp_config.json (where `timeoutSeconds` is honoured) instead of
// injecting it through session/new. The file is backed up first and restored on exit; other entries are untouched.
const GLOBAL = 'global' in args;
const MCP_CONFIG = path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');
const PROBE_ENTRY = { command: process.execPath, args: [path.join(HERE, 'mcp-long-probe.mjs'), PROBE_LOG, String(PROGRESS_MS)],
  ...(TIMEOUT_SECONDS ? { timeoutSeconds: TIMEOUT_SECONDS } : {}), ...('trusted' in args ? { trusted: true } : {}) };
let restoreConfig = () => {};
if (GLOBAL) {
  const original = fs.existsSync(MCP_CONFIG) ? fs.readFileSync(MCP_CONFIG, 'utf8') : null;
  const config = original ? JSON.parse(original) : {};
  if (config.mcpServers?.longprobe) throw new Error('mcp_config.json already has a "longprobe" entry; refusing to touch it');
  fs.writeFileSync(MCP_CONFIG, JSON.stringify({ ...config, mcpServers: { ...(config.mcpServers ?? {}), longprobe: PROBE_ENTRY } }, null, 2) + '\n');
  restoreConfig = () => {
    if (original === null) fs.rmSync(MCP_CONFIG, { force: true }); else fs.writeFileSync(MCP_CONFIG, original);
    restoreConfig = () => {};
  };
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { restoreConfig(); process.exit(130); });
  process.on('exit', () => restoreConfig());
}
const note = (s) => { notes.push(`[${el()}s] ${s}`); console.log(`[${el()}s] ${s}`); };

const agent = spawn(AGY, ['acp'], { cwd: CWD, stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
agent.stderr.on('data', (d) => log('stderr', { text: String(d).slice(0, 2000) }));
agent.on('exit', (code, sig) => { log('exit', { code, sig }); note(`agy exited code=${code} sig=${sig}`); });
let nextId = 1;
const pending = new Map();
let text = '';
readline.createInterface({ input: agent.stdout }).on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { log('raw', { line }); return; }
  log('<', msg);
  if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined) && pending.has(msg.id)) {
    const resolve = pending.get(msg.id); pending.delete(msg.id); resolve(msg); return;
  }
  if (msg.method === 'session/request_permission') {
    const opts = msg.params?.options ?? [];
    const allow = opts.find((o) => o.kind === 'allow_once' || o.optionId === 'allow') ?? opts[0];
    note(`permission requested for ${msg.params?.toolCall?.title ?? '?'} → ${allow?.optionId}`);
    send({ jsonrpc: '2.0', id: msg.id, result: { outcome: { outcome: 'selected', optionId: allow?.optionId } } });
    return;
  }
  if (msg.method === 'session/update') {
    const u = msg.params?.update ?? {};
    if (u.sessionUpdate === 'agent_message_chunk') text += u.content?.text ?? '';
    if (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') {
      note(`${u.sessionUpdate} ${u.title ?? ''} status=${u.status ?? ''}`);
    }
    return;
  }
  if (msg.id !== undefined && msg.method) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not supported' } });
});
const send = (obj) => { log('>', obj); agent.stdin.write(JSON.stringify(obj) + '\n'); };
const call = (method, params) => new Promise((resolve) => { const id = nextId++; pending.set(id, resolve); send({ jsonrpc: '2.0', id, method, params }); });

const init = await call('initialize', {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: 'coagent-long-call-spike', version: '0' },
});
note(`initialize ${init.error ? 'error ' + JSON.stringify(init.error) : 'ok ' + (init.result?.agentInfo?.version ?? '')}`);
const created = await call('session/new', {
  cwd: CWD,
  mcpServers: GLOBAL ? [] : [{ name: 'longprobe', command: PROBE_ENTRY.command, args: PROBE_ENTRY.args, env: [],
    ...(TIMEOUT_SECONDS ? { timeoutSeconds: TIMEOUT_SECONDS } : {}) }],
});
if (created.error) { note(`session/new error ${JSON.stringify(created.error)}`); process.exit(1); }
const sessionId = created.result.sessionId;
note(`session ${sessionId}`);
const prompt = await call('session/prompt', {
  sessionId,
  prompt: [{ type: 'text', text: `Call the wait_long tool exactly once with seconds=${SECONDS}. Do not call any other tool and do not run commands. When it returns, reply with exactly the text it returned, nothing else.` }],
});
note(`prompt finished: ${prompt.error ? 'error ' + JSON.stringify(prompt.error) : 'stopReason=' + prompt.result?.stopReason}`);
note(`agent text: ${JSON.stringify(text.trim().slice(0, 300))}`);

const probe = fs.existsSync(PROBE_LOG) ? fs.readFileSync(PROBE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
const pick = (dir) => probe.filter((e) => e.dir === dir);
console.log('\n=== probe summary');
console.log(JSON.stringify({
  starts: pick('call-start').map((e) => ({ seconds: e.seconds, progressToken: e.progressToken, metaKeys: Object.keys(e.meta ?? {}) })),
  progressSent: pick('progress-sent').length,
  cancelled: pick('call-cancelled'),
  done: pick('call-done'),
  probeExit: pick('probe-exit').concat(pick('probe-stdin-closed')),
}, null, 2));
console.log(`\nfull log: ${LOG}\nprobe log: ${PROBE_LOG}`);
await call('session/close', { sessionId }).catch(() => undefined);
agent.kill();
try { await new Promise((r) => { agent.once('exit', r); setTimeout(r, 3000); }); } catch {}
spawn(AGY, ['conversations', 'clean', '--yes', sessionId], { stdio: 'ignore' }).on('exit', () => process.exit(0));

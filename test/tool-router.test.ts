import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Broker } from '../src/broker/broker.js';
import type { CloudCli } from '../src/broker/cloudcli.js';
import { Git } from '../src/broker/git.js';
import { Store } from '../src/broker/store.js';
import type { ToolName } from '../src/shared/protocol.js';

describe('tool router validation', () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

  it.each(['toString', 'constructor', 'hasOwnProperty'])('rejects prototype key %s as an unknown tool', async (tool) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-router-'));
    roots.push(root);
    const store = new Store(path.join(root, 'db.sqlite'));
    store.createRun('r-router', 'lead-router', root);
    store.createAgent({ id: 'lead-router', runId: 'r-router', role: 'lead', provider: 'claude',
      providerSessionId: 'lead-provider', appSessionId: 'lead-app', cwd: root, status: 'lead' });
    const cloudcli = { apiKeyConfigured: () => true } as unknown as CloudCli;
    const prompts = { lead: () => '', worker: () => '' };
    const broker = new Broker({ store, cloudcli, git: Git, prompts });
    try {
      const result = await broker.handleTool({ tool: tool as ToolName, args: {},
        caller: { provider: 'claude', providerSessionId: 'lead-provider', cwd: root } });
      expect(result).toEqual({ ok: false, text: `Unknown tool ${tool}` });
    } finally {
      store.close();
    }
  });
});

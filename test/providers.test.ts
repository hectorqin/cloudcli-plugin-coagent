import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isProvider, PROVIDER_IDS, PROVIDER_SPECS, providerList, providerSpec } from '../src/shared/providers.js';
import { PROVIDER_PERMISSION_MODES, markProviderWarning } from '../src/broker/provider-policy.js';
import { registrationKeys } from '../src/broker/registration.js';
import { extractUsage } from '../src/broker/usage.js';
import { Store } from '../src/broker/store.js';

describe('provider registry', () => {
  it('has exactly one spec per provider id', () => {
    expect(PROVIDER_SPECS.map((spec) => spec.id).sort()).toEqual([...PROVIDER_IDS].sort());
    for (const id of PROVIDER_IDS) expect(providerSpec(id).id).toBe(id);
    expect(isProvider('claude')).toBe(true);
    expect(isProvider('other')).toBe(false);
    expect(providerList()).toBe('claude, codex, or antigravity');
  });

  it('lets per-request _meta identities win over env identities that can leak into MCP children', () => {
    // Env-based specs (those that match on env alone) must all come after every _meta-based one.
    const leakedEnv = { CLAUDE_CODE_SESSION_ID: 'outer-claude' };
    const envBased = PROVIDER_SPECS.map((spec) => !!spec.identify(leakedEnv, undefined, '/w'));
    const firstEnv = envBased.indexOf(true);
    expect(firstEnv).toBeGreaterThanOrEqual(0);
    expect(envBased.slice(firstEnv).every(Boolean)).toBe(true);
  });

  it('derives the permission-mode table and registration keys from the specs', () => {
    expect(PROVIDER_PERMISSION_MODES.codex).toEqual(['bypassPermissions', 'acceptEdits']);
    expect(registrationKeys()).toEqual(['claude', 'claude-skill', 'codex', 'codex-skill', 'antigravity']);
  });

  it('reads usage by the provider usage shape and ignores unknown providers', () => {
    const budget = (provider: string) => ({ kind: 'status', text: 'token_budget', provider,
      tokenBudget: { used: 10, total: 100, inputTokens: 7, outputTokens: 3 } });
    expect(extractUsage(budget('claude'))?.kind).toBe('context');
    expect(extractUsage(budget('codex'))?.kind).toBe('turn');
    expect(extractUsage(budget('antigravity'))?.kind).toBe('turn');
    expect(extractUsage(budget('other'))).toBeNull();
  });

  it('records a ToS warning once per provider that has one, and none for the others', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-providers-'));
    try {
      const store = new Store(path.join(tmp, 'db.sqlite'));
      store.createRun('r', 'lead', '/x');
      expect(markProviderWarning(store, 'r', 'w1', 'claude')).toBeNull();
      expect(markProviderWarning(store, 'r', 'w2', 'antigravity')).toBe(providerSpec('antigravity').tosWarning);
      expect(markProviderWarning(store, 'r', 'w3', 'antigravity')).toBeNull();
      expect(store.run('r')?.warnedProviders).toEqual(['antigravity']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isProvider, PROVIDER_IDS, PROVIDER_SPECS, providerList, providerSpec } from '../src/shared/providers.js';
import { PROVIDER_PERMISSION_MODES, markProviderWarning } from '../src/broker/provider-policy.js';
import { installProviderSkills, registrationKeys, removeProviderSkills, SKILL_MARKER, SKILL_NAMES, skillSourcePath } from '../src/broker/registration.js';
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

  it('derives the permission-mode table, Antigravity skillDir, and registration keys from the specs', () => {
    expect(PROVIDER_PERMISSION_MODES.codex).toEqual(['bypassPermissions', 'acceptEdits']);
    expect(providerSpec('antigravity').skillDir).toEqual(['.agents', 'skills', 'coagent']);
    expect(registrationKeys()).toEqual(['claude', 'claude-skill', 'codex', 'codex-skill', 'antigravity', 'antigravity-skill']);
  });

  it('installs and removes both coagent and coagent-delegate skills across providers without conflicting on shared ~/.agents/skills', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-dual-skills-'));
    try {
      const shim = path.resolve('dist/mcp-shim.js');
      expect(SKILL_NAMES).toEqual(['coagent', 'coagent-delegate']);
      for (const name of SKILL_NAMES) {
        const source = skillSourcePath(shim, name);
        expect(fs.existsSync(source)).toBe(true);
      }
      expect(fs.readFileSync(skillSourcePath(shim, 'coagent'), 'utf8')).toContain('disable-model-invocation: true');
      expect(fs.readFileSync(skillSourcePath(shim, 'coagent-delegate'), 'utf8')).not.toContain('disable-model-invocation');

      const first = installProviderSkills(shim, { home });
      expect(first).toEqual({
        'claude-skill': 'registered (updated)',
        'codex-skill': 'registered (updated)',
        'antigravity-skill': 'registered (updated)',
      });
      for (const root of [path.join(home, '.claude', 'skills'), path.join(home, '.agents', 'skills')]) {
        for (const name of SKILL_NAMES) {
          expect(fs.existsSync(path.join(root, name, 'SKILL.md'))).toBe(true);
          expect(fs.existsSync(path.join(root, name, SKILL_MARKER))).toBe(true);
        }
      }

      // Idempotent second pass
      expect(installProviderSkills(shim, { home })).toEqual({
        'claude-skill': 'registered',
        'codex-skill': 'registered',
        'antigravity-skill': 'registered',
      });

      // Preserve a user-managed coagent skill while still managing coagent-delegate
      const claudeCoagent = path.join(home, '.claude', 'skills', 'coagent');
      fs.rmSync(path.join(claudeCoagent, SKILL_MARKER));
      fs.writeFileSync(path.join(claudeCoagent, 'SKILL.md'), 'custom user skill');
      const partialRemove = removeProviderSkills({ home });
      expect(partialRemove).toEqual({
        'claude-skill': 'skipped: user-managed skill',
        'codex-skill': 'removed',
        'antigravity-skill': 'removed',
      });
      expect(fs.readFileSync(path.join(claudeCoagent, 'SKILL.md'), 'utf8')).toBe('custom user skill');
      expect(fs.existsSync(path.join(home, '.claude', 'skills', 'coagent-delegate'))).toBe(false);
      expect(fs.existsSync(path.join(home, '.agents', 'skills', 'coagent'))).toBe(false);
      expect(fs.existsSync(path.join(home, '.agents', 'skills', 'coagent-delegate'))).toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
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

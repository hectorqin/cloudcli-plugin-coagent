import { describe, expect, it, vi } from 'vitest';
import { completionQuery, getInputCompletions, normalizeProvider, type PluginCompletionContext, type PluginProviderInfo } from '../src/frontend/completions.js';
import * as entry from '../src/frontend/index.js';

const ctx = (text: string, extra: Partial<PluginCompletionContext> = {}): PluginCompletionContext => ({
  trigger: '#', query: text.replace(/^\s*#/, ''), textBeforeCursor: text, project: null, sessionId: 's', provider: 'claude', ...extra,
});
const providers: PluginProviderInfo[] = [
  { id: 'claude', label: 'Claude', available: true, models: [{ value: 'opus', label: 'Opus 5.5' }, { value: 'sonnet', label: 'Sonnet' }] },
  { id: 'codex', label: 'Codex', available: true, models: [{ value: 'gpt-5.5', label: 'GPT 5.5' }, { value: 'gpt-5.5-mini' }] },
  { id: 'antigravity', label: 'Antigravity', available: false, models: [{ value: 'gemini-3-pro', label: 'Neon Gemini' }] },
];

describe('# input completions', () => {
  it('is exported from the tab entry module', () => {
    expect(entry.getInputCompletions).toBe(getInputCompletions);
  });

  it('only triggers at the start of the message', () => {
    expect(completionQuery('#')).toBe('');
    expect(completionQuery('  #cod')).toBe('cod');
    expect(completionQuery('\n  #codex:')).toBe('codex:');
    expect(completionQuery('hello #codex')).toBeNull();
    expect(completionQuery('first line\n#codex')).toBeNull();
    expect(completionQuery('#123')).toBeNull();
    expect(completionQuery('# ')).toBeNull();
    expect(completionQuery('# Heading')).toBeNull();
    expect(completionQuery('##')).toBeNull();
  });

  it('returns nothing for other triggers or positions', async () => {
    expect(await getInputCompletions(ctx('#', { trigger: '/' }))).toEqual([]);
    expect(await getInputCompletions(ctx('see #codex', { query: 'codex' }))).toEqual([]);
    expect(await getInputCompletions(ctx('#123'))).toEqual([]);
    expect(await getInputCompletions(ctx('# '))).toEqual([]);
    expect(await getInputCompletions(ctx('a\n#co', { query: 'co' }))).toEqual([]);
  });

  it('lists agent aliases at level one, marking the current session and unavailable providers', async () => {
    const items = await getInputCompletions(ctx('#'), { listProviders: async () => providers });
    expect(items.map((i) => i.label)).toEqual(['#claude', '#codex', '#agy']);
    expect(items.map((i) => i.insertText)).toEqual(['#claude ', '#codex ', '#agy ']);
    expect(items[0].detail).toContain('当前会话');
    expect(items[2].detail).toContain('不可用');
    expect(items[1].description).toContain(':');
    expect(items.every((i) => i.group === 'CoAgent')).toBe(true);
    expect(items[2].providerIcon).toBe('antigravity');
  });

  it('filters aliases by the query (alias, provider id or label)', async () => {
    expect((await getInputCompletions(ctx('#co'))).map((i) => i.label)).toEqual(['#codex']);
    expect((await getInputCompletions(ctx('#anti'))).map((i) => i.label)).toEqual(['#agy']);
    expect((await getInputCompletions(ctx('#AG'))).map((i) => i.label)).toEqual(['#agy']);
    expect(await getInputCompletions(ctx('#zzz'))).toEqual([]);
  });

  it('works without host APIs and tolerates failing ones', async () => {
    expect((await getInputCompletions(ctx('#'))).length).toBe(3);
    const items = await getInputCompletions(ctx('#'), {
      listProviders: async () => { throw new Error('offline'); },
      rpc: async () => { throw new Error('broker down'); },
    });
    expect(items.length).toBe(3);
  });

  it('marks providers disabled in the CoAgent config when rpc is available', async () => {
    const rpc = vi.fn(async () => ({ providersEnabled: { claude: true, codex: false, antigravity: true } }));
    const items = await getInputCompletions(ctx('#codex'), { rpc });
    expect(rpc).toHaveBeenCalledWith('GET', 'config');
    expect(items[0].detail).toContain('停用');
  });

  it('lists the provider models at level two, filtered by value or label', async () => {
    const host = { listProviders: async () => providers };
    const codex = await getInputCompletions(ctx('#codex:'), host);
    expect(codex).toEqual([
      expect.objectContaining({ label: '#codex:gpt-5.5', insertText: '#codex:gpt-5.5 ', description: 'GPT 5.5' }),
      expect.objectContaining({ label: '#codex:gpt-5.5-mini', insertText: '#codex:gpt-5.5-mini ' }),
    ]);
    expect((await getInputCompletions(ctx('#codex:MINI'), host)).map((i) => i.label)).toEqual(['#codex:gpt-5.5-mini']);
    expect((await getInputCompletions(ctx('#agy:neon'), host)).map((i) => i.label)).toEqual(['#agy:gemini-3-pro']);
    expect((await getInputCompletions(ctx('#antigravity:gem'), host)).map((i) => i.label)).toEqual(['#agy:gemini-3-pro']);
    expect((await getInputCompletions(ctx('#claude:op'), host)).map((i) => i.description)).toEqual(['Opus 5.5']);
  });

  it('uses the token in textBeforeCursor even when the host query is empty or cut at the colon', async () => {
    const host = { listProviders: async () => providers };
    for (const query of ['', 'codex', 'zzz']) {
      expect((await getInputCompletions(ctx('#codex:gpt', { query }), host)).map((i) => i.label))
        .toEqual(['#codex:gpt-5.5', '#codex:gpt-5.5-mini']);
    }
    expect((await getInputCompletions(ctx('#co', { query: '' }))).map((i) => i.label)).toEqual(['#codex']);
  });

  it('degrades to [] at level two without models or for unknown providers', async () => {
    expect(await getInputCompletions(ctx('#codex:'))).toEqual([]);
    expect(await getInputCompletions(ctx('#codex:'), { listProviders: async () => [] })).toEqual([]);
    expect(await getInputCompletions(ctx('#codex:'), { listProviders: async () => { throw new Error('x'); } })).toEqual([]);
    expect(await getInputCompletions(ctx('#gemini:'), { listProviders: async () => providers })).toEqual([]);
  });

  it('normalizes provider aliases', () => {
    expect(normalizeProvider('agy')).toBe('antigravity');
    expect(normalizeProvider('Antigravity')).toBe('antigravity');
    expect(normalizeProvider('codex')).toBe('codex');
    expect(normalizeProvider('x')).toBeNull();
  });
});

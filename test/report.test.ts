import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { generateRunReport } from '../src/broker/report.js';
import { Store } from '../src/broker/store.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

describe('run report', () => {
  it('renders persisted run facts as stable Markdown', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-report-')); roots.push(root);
    const store = new Store(path.join(root, 'db.sqlite'), () => new Date('2026-12-01T00:00:00.000Z'));
    store.createRun('r-one', 'lead-one', '/repo', 'pull_request');
    store.createAgent({ id: 'lead-one', runId: 'r-one', role: 'lead', provider: 'claude', cwd: '/repo', status: 'lead' });
    store.createAgent({ id: 'coder-one', runId: 'r-one', role: 'coder', provider: 'codex', cwd: '/repo-wt', status: 'reported' });
    store.setAgentResult('coder-one', { summary: 'Implemented archive.', details: null, files: ['src/archive.ts'],
      verification: 'npm test', openIssues: 'Document retention.' });
    store.addGate('r-one', 'plan', 'lead-one', null, 'Build archive support.');
    const review = store.addReview('r-one', 'coder-one', 1, null, 'claude', 'abc', 'passed');
    store.decideReview(review, 'passed', 'pass', []);
    store.setRunQuotaPolicy('r-one', { codex: 1 }, 30, 5000);
    store.addEvent('r-one', 'coder-one', 'merge', { commit: 'deadbeef' });
    store.endRun('r-one');
    expect(generateRunReport(store, 'r-one')).toMatchSnapshot();
    store.close();
  });

  it('renders ad-hoc runs with their recorded end reason and unprocessed worktrees', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-report-')); roots.push(root);
    const store = new Store(path.join(root, 'db.sqlite'), () => new Date('2026-12-01T00:00:00.000Z'));
    store.createRun('r-adhoc', 'lead-a', '/repo', 'local', null, 'adhoc');
    store.createAgent({ id: 'lead-a', runId: 'r-adhoc', role: 'lead', provider: 'claude', cwd: '/repo', status: 'lead' });
    store.createAgent({ id: 'helper-a', runId: 'r-adhoc', role: 'helper', provider: 'codex', cwd: '/repo', status: 'reported' });
    store.createAgent({ id: 'coder-live', runId: 'r-adhoc', role: 'coder', provider: 'codex', cwd: '/wt/live', status: 'reported',
      writable: true, branch: 'b-live', worktreePath: '/wt/live' });
    store.createAgent({ id: 'coder-gone', runId: 'r-adhoc', role: 'coder', provider: 'claude', cwd: '/wt/gone', status: 'ended',
      writable: true, branch: 'b-gone', worktreePath: '/wt/gone' });
    store.createAgent({ id: 'coder-done', runId: 'r-adhoc', role: 'coder', provider: 'claude', cwd: '/wt/done', status: 'merged',
      writable: true, branch: 'b-done', worktreePath: '/wt/done' });
    store.addEvent('r-adhoc', null, 'run_ended', { reason: 'adhoc_idle' });
    store.endRun('r-adhoc', ['coder-live', 'coder-done']);
    const report = generateRunReport(store, 'r-adhoc');
    expect(report).toContain('- Kind: adhoc');
    expect(report).toContain('- End reason: adhoc_idle');
    expect(report).toContain('No plan (ad-hoc delegation)');
    expect(report).toContain('coder-live: /wt/live\n');
    expect(report).toContain('coder-gone: /wt/gone (abandoned; retained for cleanup)');
    expect(report).not.toMatch(/coder-done: \/wt\/done|helper-a: /);
    store.close();
  });

  it('uses the run_ended reason verbatim and falls back to "ended" without one', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-report-')); roots.push(root);
    const store = new Store(path.join(root, 'db.sqlite'), () => new Date('2026-12-01T00:00:00.000Z'));
    for (const id of ['r-a', 'r-b']) {
      store.createRun(id, `lead-${id}`, '/repo');
      store.createAgent({ id: `lead-${id}`, runId: id, role: 'lead', provider: 'claude', cwd: '/repo', status: 'lead' });
    }
    store.addEvent('r-a', null, 'run_ended', { reason: 'newPhase' });
    store.endRun('r-a'); store.endRun('r-b');
    expect(generateRunReport(store, 'r-a')).toContain('- End reason: newPhase');
    expect(generateRunReport(store, 'r-b')).toContain('- End reason: ended');
    store.close();
  });
});

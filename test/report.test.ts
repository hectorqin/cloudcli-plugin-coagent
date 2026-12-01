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
});

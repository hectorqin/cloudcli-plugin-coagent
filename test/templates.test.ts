import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadTemplates, parseTemplate } from '../src/broker/templates.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const root = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coagent-template-')); roots.push(dir); return dir; };
const markdown = (name: string, description = name, extra = '') => `---
name: ${name}
description: ${description}
steps:
  - role: coder
    provider: claude
    note: Write a regression test first.
auto_review: true
max_rounds: 2
merge_strategy: pull_request
${extra}---
Plan ${name}.
`;

describe('plan templates', () => {
  it('parses the supported frontmatter schema and body', () => {
    expect(parseTemplate(markdown('sample', 'A sample', 'budget: 42\nauto_handoff_after_minutes: 15\n'))).toMatchObject({
      name: 'sample', description: 'A sample', autoReview: true, maxRounds: 2, mergeStrategy: 'pull_request',
      budget: 42, autoHandoffAfterMinutes: 15, body: 'Plan sample.',
      steps: [{ role: 'coder', provider: 'claude', note: 'Write a regression test first.' }],
    });
  });

  it.each([
    ['unknown fields', markdown('bad', 'bad', 'mystery: x\n'), /unknown frontmatter field mystery/],
    ['invalid booleans', markdown('bad').replace('auto_review: true', 'auto_review: yes'), /auto_review must be true or false/],
    ['invalid names', markdown('../bad'), /name must use lowercase/],
    ['missing body', markdown('bad').replace('Plan bad.', ''), /body must not be empty/],
    ['invalid provider', markdown('bad').replace('provider: claude', 'provider: other'), /provider must be claude, codex, or antigravity/],
    ['duplicate steps', markdown('bad').replace('auto_review:', 'steps:\n  - role: tester\nauto_review:'), /duplicate field steps/],
    ['inline comments', markdown('bad').replace('description: bad', 'description: bad # comment'), /inline YAML comments are not supported/],
    ['fractional budget', markdown('bad', 'bad', 'budget: 1.5\n'), /budget must be a positive integer/],
  ])('rejects %s with a clear error', (_label, input, expected) => {
    expect(() => parseTemplate(input as string, 'fixture.md')).toThrow(expected as RegExp);
  });

  it('loads repository before user before built-ins and keeps source metadata', () => {
    const repo = root();
    const data = root();
    fs.mkdirSync(path.join(repo, '.coagent/templates'), { recursive: true });
    fs.mkdirSync(path.join(data, 'templates'), { recursive: true });
    fs.writeFileSync(path.join(data, 'templates/bugfix.md'), markdown('bugfix', 'user bugfix'));
    fs.writeFileSync(path.join(repo, '.coagent/templates/bugfix.md'), markdown('bugfix', 'repo bugfix'));
    fs.writeFileSync(path.join(data, 'templates/custom.md'), markdown('custom', 'user custom'));

    const templates = loadTemplates(repo, data);
    expect(templates.find((item) => item.name === 'bugfix')).toMatchObject({ description: 'repo bugfix', source: 'repo' });
    expect(templates.find((item) => item.name === 'custom')).toMatchObject({ source: 'user' });
    expect(templates.find((item) => item.name === 'standard-pipeline')).toMatchObject({ source: 'built-in' });
  });

  it('rejects a symlink that escapes its templates directory', () => {
    const repo = root();
    const outside = path.join(root(), 'escape.md');
    const dir = path.join(repo, '.coagent/templates');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(outside, markdown('escape'));
    fs.symlinkSync(outside, path.join(dir, 'escape.md'));
    expect(() => loadTemplates(repo, root())).toThrow(/symlink points outside/);
  });
});

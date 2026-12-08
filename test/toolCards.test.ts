import { describe, expect, it } from 'vitest';
import { agentsFor, cardHtml, delegatedAgentId, leadDirtyHtml, resultText, unreviewedGateHtml, type ToolContext } from '../src/frontend/toolCards.js';
import type { AgentDTO, GateDTO, RunDetailDTO, StateDTO } from '../src/shared/protocol.js';

const agent = (id: string, role: string, extra: Partial<AgentDTO> = {}): AgentDTO => ({
  id, runId: 'r', role, provider: 'claude', providerSessionId: null, appSessionId: `app-${id}`, cwd: '/x', branch: null,
  worktreePath: null, status: 'idle', task: null, result: null, lastError: null, busy: false, activity: [],
  usage: { turns: 0, totalMs: null, currentTurnMs: null, lastContextTokens: null, contextWindow: null, inputTokens: null, outputTokens: null },
  ...extra,
});
const run: RunDetailDTO = {
  run: { id: 'r', leadAgentId: 'lead', projectPath: '/x', status: 'active', planStatus: 'approved', createdAt: '', usage: { turns: 0, totalMs: null, inputTokens: null, outputTokens: null } },
  agents: [
    agent('lead', 'lead', { status: 'lead' }),
    agent('coder-1', 'coder', { busy: true, status: 'running', activity: [{ ts: '', text: 'Edit: src/a.ts' }, { ts: '', text: 'Bash: npm test' }] }),
    agent('reviewer-2', 'reviewer', { provider: 'codex', status: 'reported', result: 'LGTM <ok>' }),
  ],
  messages: [], events: [],
  gates: [{ id: 7, runId: 'r', kind: 'plan', requestedBy: 'lead', subjectAgent: null, payload: 'p', status: 'pending', comment: null, createdAt: '', snapshot: null }],
};
const state = { setup: { apiKeyConfigured: true, registration: {}, autoRegister: true }, me: 'lead', current: run, runs: [] } as StateDTO;
const ctx = (toolName: string, toolInput: unknown, result: string | null, status: ToolContext['status'] = 'completed'): ToolContext => ({
  toolName: `mcp__coagent__${toolName}`, toolId: 't', toolInput, status, theme: 'dark', project: null, sessionId: 'app-lead',
  toolResult: result === null ? null : { content: [{ type: 'text', text: result }], isError: false },
});

describe('tool cards', () => {
  it('renders merge review rounds/findings and escapes their content', () => {
    const reviewed: RunDetailDTO = {
      ...run,
      gates: [{
        id: 9, runId: 'r', kind: 'merge', requestedBy: 'lead', subjectAgent: 'coder-1', payload: 'merge', status: 'pending',
        comment: null, createdAt: '', snapshot: {
          workerHead: '1234567890abcdef', leadHead: 'lead', mergeBase: 'base', files: [], diffTruncated: false,
          reviews: [{ id: 1, runId: 'r', subjectWorker: 'coder-1', round: 1, reviewerAgent: 'reviewer-2', provider: 'codex',
            status: 'blocked', verdict: 'block', workerHead: '123', createdAt: '', decidedAt: '',
            findings: [{ severity: 'high<script>', file: 'src/<x>.ts', line: 7, problem: '<broken>', fix: 'escape & fix' }] }],
        },
      }],
    };
    const html = cardHtml(ctx('request_merge', { worker: 'coder-1' }, 'gate #9'), { ...state, current: reviewed });
    expect(html).toContain('round 1 · block · codex');
    expect(html).toContain('high&#60;script&#62;');
    expect(html).toContain('src/&#60;x&#62;.ts');
    expect(html).not.toContain('<broken>');
  });
  it('offers Resume for failed/interrupted workers and Resume now / Cancel auto-resume for paused ones', () => {
    const r2: RunDetailDTO = {
      ...run,
      agents: [
        agent('lead', 'lead', { status: 'lead' }),
        agent('coder-1', 'coder', { status: 'paused', pauseReason: 'usage limit', resumeAt: '2026-11-26T19:14:00.000Z' }),
        agent('coder-2', 'coder', { status: 'error', lastError: 'boom' }),
        agent('coder-3', 'coder', { status: 'interrupted' }),
        agent('coder-4', 'coder', { status: 'reported' }),
      ],
    };
    const html = cardHtml(ctx('wait_for_agents', {}, null, 'running'), { ...state, current: r2 });
    expect(html).toContain('auto-resume at 19:14 UTC');
    expect(html).toContain('<button data-resume="coder-1">Resume now</button><button data-cancel-resume="coder-1">Cancel auto-resume</button>');
    expect(html).toContain('<button data-resume="coder-2">Resume</button>');
    expect(html).toContain('<button data-resume="coder-3">Resume</button>');
    expect(html).not.toContain('data-resume="coder-4"');
    const spawnCard = cardHtml(ctx('spawn_agent', { role: 'coder', task: 't' }, 'Spawned coder-2 (role coder)'), { ...state, current: r2 });
    expect(spawnCard).toContain('<button data-resume="coder-2">Resume</button>');
  });

  it('reads MCP block results', () => {
    expect(resultText({ content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }], isError: false })).toBe('a\nb');
    expect(resultText({ content: 'plain', isError: false })).toBe('plain');
  });

  it('spawn_agent is one compact line (status + link); activity is left to the wait card', () => {
    const c = ctx('spawn_agent', { role: 'coder', task: 'do it' }, 'Spawned coder-1 (role coder, provider claude) in /x');
    expect(agentsFor(c, run).map((a) => a.id)).toEqual(['coder-1']);
    const html = cardHtml(c, state);
    expect(html).toContain('working');
    expect(html).toContain('data-open="app-coder-1"');
    expect(html).not.toContain('Bash: npm test');
  });

  it('request_review resolves only its subject and newly spawned reviewer, not reviewers from older rounds', () => {
    const r2: RunDetailDTO = { ...run, agents: [...run.agents, agent('reviewer-old', 'reviewer', { status: 'ended' })] };
    const c = ctx('request_review', { worker: 'coder-1' }, 'Requested review round 2. Spawned reviewer-2 on codex.');
    expect(agentsFor(c, r2).map((a) => a.id)).toEqual(['coder-1', 'reviewer-2']);
  });

  it('wait_for_agents shows live activity while running', () => {
    expect(cardHtml(ctx('wait_for_agents', {}, null, 'running'), state)).toContain('Bash: npm test');
  });

  it('wait_for_agents lists the targeted workers (default: all) and escapes results', () => {
    expect(agentsFor(ctx('wait_for_agents', {}, null, 'running'), run).map((a) => a.id)).toEqual(['coder-1', 'reviewer-2']);
    expect(agentsFor(ctx('wait_for_agents', { agents: ['reviewer-2'] }, null, 'running'), run).map((a) => a.id)).toEqual(['reviewer-2']);
    const html = cardHtml(ctx('wait_for_agents', { mode: 'any' }, null, 'running'), state);
    expect(html).toContain('waiting for first result · 1 working');
    expect(html).toContain('LGTM &#60;ok&#62;');
  });

  describe('wait_for_agents with workers from earlier rounds', () => {
    // Round 1: old-1 and old-2 (merged / reported). Round 2: new-1 and new-2.
    const ev = (id: number, type: 'wait_start' | 'wait_end', data: Record<string, unknown> = {}) =>
      ({ id, runId: 'r', agentId: 'lead', type, data, createdAt: '' });
    const rounds = (events: RunDetailDTO['events']): RunDetailDTO => ({
      ...run,
      agents: [
        agent('lead', 'lead', { status: 'lead' }),
        agent('old-1', 'coder', { status: 'merged' }),
        agent('old-2', 'reviewer', { status: 'reported', result: 'old review' }),
        agent('new-1', 'coder', { busy: true, status: 'running', activity: [{ ts: '', text: 'Bash: npm run build' }] }),
        agent('new-2', 'coder', { status: 'reported', result: 'done 2' }),
      ],
      events,
    });
    const st = (r: RunDetailDTO) => ({ ...state, current: r }) as StateDTO;
    const ids = (c: ToolContext, r: RunDetailDTO) => agentsFor(c, r).map((a) => a.id);

    it('running: uses the open wait_start targets and folds the rest away', () => {
      const r = rounds([ev(1, 'wait_start', { mode: 'all', agents: ['old-1', 'old-2'] }), ev(2, 'wait_end'),
        ev(3, 'wait_start', { mode: 'all', agents: ['new-1', 'new-2'] })]);
      const c = ctx('wait_for_agents', {}, null, 'running');
      expect(ids(c, r)).toEqual(['new-1', 'new-2']);
      const html = cardHtml(c, st(r));
      expect(html).toContain('waiting for all results · 1 working');
      expect(html).toContain('Bash: npm run build');
      expect(html).toContain('<summary>2 other agents in this run</summary>');
      // Old workers only appear inside the collapsed section.
      const [main, rest] = html.split('other agents in this run');
      expect(main).not.toContain('old-1');
      expect(rest).toContain('old-1');
      expect(rest).toContain('old-2');
    });

    it('completed: uses the authoritative "Waited on" list, not the inbox senders', () => {
      const r = rounds([ev(1, 'wait_start', { agents: ['old-1', 'old-2'] }), ev(2, 'wait_end'),
        ev(3, 'wait_start', { agents: ['new-1', 'new-2'] }), ev(4, 'wait_end')]);
      // Targets new-1 (working) and new-2 (reported); old-2 (not a target) sent an urgent question; new-2's result too.
      const urgent = '[coagent] 2 new message(s) for lead:\n\n### From old-2 · message\nQuick question\n\n### From new-2 · result\ndone 2'
        + '\n\nStill working: new-1. Call wait_for_agents again to keep waiting.\n\nWaited on: new-1, new-2.';
      const c = ctx('wait_for_agents', {}, urgent);
      expect(ids(c, r)).toEqual(['new-1', 'new-2']);
      const html = cardHtml(c, st(r));
      expect(html).toContain('2 other agents in this run');
      expect(html.split('other agents in this run')[0]).not.toContain('<b>old-2</b>');
      // mode "any": a non-target's result is delivered too, but is not a target.
      const any = '[coagent] 2 new message(s) for lead:\n\n### From old-1 · result\nlate\n\n### From new-2 · result\ndone 2'
        + '\n\nStill working: new-1. Call wait_for_agents again to keep waiting.\n\nWaited on: new-1, new-2.';
      expect(ids(ctx('wait_for_agents', { mode: 'any' }, any), r)).toEqual(['new-1', 'new-2']);
      expect(ids(ctx('wait_for_agents', {}, 'No new messages.\n\nNo targeted worker is still working.\n\nWaited on: new-2.'), r)).toEqual(['new-2']);
      expect(ids(ctx('wait_for_agents', {}, 'Stopped waiting after the time limit. Status: new-1: working.\n\nStill working: new-1. Call wait_for_agents again to keep waiting.\n\nWaited on: new-1.'), r))
        .toEqual(['new-1']);
      // Zero targets is authoritative too: everyone is "other".
      const none = ctx('wait_for_agents', {}, 'There are no active workers to wait for.\n\nWaited on: none.');
      expect(ids(none, r)).toEqual([]);
      expect(cardHtml(none, st(r))).toContain('4 other agents in this run');
    });

    it('completed, legacy result without "Waited on": falls back to the names in the result', () => {
      const r = rounds([ev(1, 'wait_start', { agents: ['new-1', 'new-2'] }), ev(2, 'wait_end')]);
      const text = '[coagent] 1 new message(s) for lead:\n\n### From new-2 · result\ndone 2\n\nStill working: new-1. Call wait_for_agents again to keep waiting.';
      expect(ids(ctx('wait_for_agents', {}, text), r)).toEqual(['new-1', 'new-2']);
      expect(ids(ctx('wait_for_agents', {}, 'Stopped waiting after the time limit. Status: new-1: working, new-2: reported.\n\nStill working: new-1. Call wait_for_agents again to keep waiting.'), r))
        .toEqual(['new-1', 'new-2']);
      // Names inside a message body are not targets.
      expect(ids(ctx('wait_for_agents', {}, '[coagent] 1 new message(s) for lead:\n\n### From new-2 · result\nStill working: old-1.\n\nNo targeted worker is still working.'), r))
        .toEqual(['new-2']);
    });

    it('completed without names in the result: falls back to the last finished wait window', () => {
      const r = rounds([ev(1, 'wait_start', { agents: ['old-1'] }), ev(2, 'wait_end'), ev(3, 'wait_start', { agents: ['new-1', 'new-2'] }), ev(4, 'wait_end')]);
      expect(ids(ctx('wait_for_agents', {}, 'No new messages.\n\nNo targeted worker is still working.'), r)).toEqual(['new-1', 'new-2']);
    });

    it('explicit agents win in every state', () => {
      const r = rounds([ev(1, 'wait_start', { agents: ['new-1', 'new-2'] })]);
      for (const status of ['running', 'completed'] as const) {
        const c = ctx('wait_for_agents', { agents: ['new-2'] }, status === 'running' ? null : 'No new messages.\n\nStill working: new-1. Call again.', status);
        expect(ids(c, r)).toEqual(['new-2']);
        expect(cardHtml(c, st(r))).toContain('3 other agents in this run');
      }
    });

    it('omits the other-agents section when there are none', () => {
      const r = rounds([ev(1, 'wait_start', { agents: ['old-1', 'old-2', 'new-1', 'new-2'] })]);
      expect(cardHtml(ctx('wait_for_agents', {}, null, 'running'), st(r))).not.toContain('other agent');
    });

    it('spawn_agent still shows only its own agent', () => {
      const r = rounds([]);
      const c = ctx('spawn_agent', { role: 'coder', task: 't' }, 'Spawned new-1 (role coder, provider claude) in /x');
      expect(ids(c, r)).toEqual(['new-1']);
      const html = cardHtml(c, st(r));
      expect(html).not.toContain('old-1');
      expect(html).not.toContain('new-2');
    });
  });

  it('submit_plan shows the pending gate and where to answer it', () => {
    const html = cardHtml(ctx('submit_plan', { plan: 'step 1' }, null, 'running'), state);
    expect(html).toContain('Plan approval');
    expect(html).toContain('pending');
    expect(html).toContain('answer the form below');
    expect(html).toContain('step 1');
  });

  it('shows an escaped merge file list and collapsible truncated diff', () => {
    const merge = {
      id: 8, runId: 'r', kind: 'merge' as const, requestedBy: 'lead', subjectAgent: 'coder-1', payload: 'ready',
      status: 'pending' as const, comment: null, createdAt: '', snapshot: {
        workerHead: '1234567890abcdef', leadHead: 'abcdef', mergeBase: 'aaaa',
        files: [
          { path: '<script>.ts', oldPath: null, status: 'M', additions: 2, deletions: 1, binary: false },
          { path: 'image.bin', oldPath: null, status: 'A', additions: null, deletions: null, binary: true },
        ],
        diffTruncated: true,
      },
    };
    const mergeState = { ...state, current: { ...run, gates: [...run.gates, merge] } };
    const html = cardHtml(ctx('request_merge', { worker: 'coder-1' }, 'Merge request submitted as gate #8.'), mergeState);
    expect(html).toContain('Reviewed commit 1234567890');
    expect(html).toContain('&#60;script&#62;.ts');
    expect(html).toContain('+2');
    expect(html).toContain('-1');
    expect(html).toContain('binary');
    expect(html).toContain('View diff (truncated at 200 KB)');
    expect(html).toContain('data-diff="8"');
  });

  it('falls back gracefully without state', () => {
    expect(cardHtml(ctx('send_message', { to: 'lead', body: 'hi' }, 'Message queued'), null)).toContain('→ lead: hi');
  });

  describe('delegate card', () => {
    const helper = agent('helper-9f', 'helper', { provider: 'codex', status: 'running', busy: true, writable: false,
      resultDeliveryPolicy: 'none', activity: [{ ts: '', text: 'Read: docs/<a>.md' }] });
    const coder = agent('coder-7', 'coder', { provider: 'antigravity', status: 'reported', writable: true, unmergedWarning: true, result: 'done' });
    const adhoc: RunDetailDTO = { ...run, run: { ...run.run, kind: 'adhoc' }, agents: [...run.agents, helper, coder] };
    const st = { ...state, current: adhoc };

    it('parses the helper id from the delegate result', () => {
      expect(delegatedAgentId('codex·helper-9f delegated (explicit provider). Track it at coagent://run/r.')).toBe('helper-9f');
      expect(delegatedAgentId('Note: x\n\nantigravity·coder-7 delegated (auto) on coagent/r/coder-7.')).toBe('coder-7');
      expect(delegatedAgentId('Delegation delegate-1 is budget_pending at gate #4.')).toBeNull();
      expect(agentsFor(ctx('delegate', {}, 'codex·helper-9f delegated (x).'), adhoc).map((a) => a.id)).toEqual(['helper-9f']);
    });

    it('shows provider, role, read-only/writable, task, helper id, open session, status and activity', () => {
      const html = cardHtml(ctx('delegate', { task: 'Survey <the> code', notify: 'none' }, 'codex·helper-9f delegated (explicit provider).'), st);
      expect(html).toContain('委派');
      expect(html).toContain('codex · helper · 只读 — Survey &#60;the&#62; code');
      expect(html).toContain('<b>helper-9f</b>');
      expect(html).toContain('data-open="app-helper-9f"');
      expect(html).toContain('working');
      expect(html).toContain('Read: docs/&#60;a&#62;.md');
      expect(html).toContain('静默');
    });

    it('shows writable helpers and the merge-or-abandon hint', () => {
      const html = cardHtml(ctx('delegate', { task: 'fix', write: true }, 'antigravity·coder-7 delegated (auto).'), st);
      expect(html).toContain('antigravity · coder · 可写');
      expect(html).toContain('待合并或放弃');
      expect(html).toContain('Result summary');
    });

    it('renders a pending or budget-blocked delegation from its input', () => {
      const pending = cardHtml(ctx('delegate', { task: 't', provider: 'claude', write: true }, null, 'running'), st);
      expect(pending).toContain('claude · coder · 可写 — t');
      expect(pending).toContain('running');
      const budget = cardHtml(ctx('delegate', { task: 't' }, 'Delegation delegate-1 is budget_pending at gate #4.'), st);
      expect(budget).toContain('Over budget');
      expect(budget).toContain('helper · 只读');
    });
  });

  describe('unreviewed merge gate', () => {
    const g = (extra: Partial<GateDTO> = {}): GateDTO => ({
      id: 12, runId: 'r', kind: 'merge', requestedBy: 'lead', subjectAgent: 'coder-1', payload: 'ready', status: 'pending', comment: null,
      createdAt: '', unreviewed: true, leadDirty: false, reviewProvider: 'codex',
      snapshot: { workerHead: 'abcdef1234', leadHead: 'l', mergeBase: 'b', diffTruncated: false,
        files: [{ path: 'a.ts', oldPath: null, status: 'M', additions: 2, deletions: 1, binary: false }] }, ...extra,
    });

    it('labels it, warns about a dirty lead and offers merge / review / reject', () => {
      const html = unreviewedGateHtml(g({ leadDirty: true }));
      expect(html).toContain('未经 agent 审查');
      expect(leadDirtyHtml(g({ leadDirty: true }))).toContain('lead 工作区存在未提交改动');
      expect(html).toContain('data-gate-approve="12">直接合并');
      expect(html).toContain('data-gate-review="12">先让 codex 审查');
      expect(html).toContain('data-gate-reject="12"');
    });

    it('disables review without a review provider and drops buttons once decided', () => {
      const none = unreviewedGateHtml(g({ reviewProvider: null }));
      expect(none).toContain('data-gate-review="12" disabled');
      expect(none).toContain('无可用审查 provider');
      expect(none).not.toContain('lead 工作区');
      const decided = unreviewedGateHtml(g({ status: 'approved' }));
      expect(decided).toContain('未经 agent 审查');
      expect(decided).not.toContain('data-gate-approve');
      expect(unreviewedGateHtml(g({ unreviewed: false }))).toBe('');
      expect(unreviewedGateHtml(undefined)).toBe('');
    });

    it('warns about a dirty lead on reviewed merge gates too, and only while pending', () => {
      expect(leadDirtyHtml(g({ unreviewed: false, leadDirty: true }))).toContain('未提交改动');
      expect(leadDirtyHtml(g({ leadDirty: true, status: 'approved' }))).toBe('');
      expect(leadDirtyHtml(g({ leadDirty: false }))).toBe('');
      const html = cardHtml(ctx('request_merge', { worker: 'coder-1' }, 'gate #12'),
        { ...state, current: { ...run, gates: [g({ unreviewed: false, leadDirty: true })] } });
      expect(html).toContain('未提交改动');
      expect(html).not.toContain('未经 agent 审查');
    });

    it('is part of the request_merge card next to the full diff', () => {
      const html = cardHtml(ctx('request_merge', { worker: 'coder-1' }, 'gate #12'), { ...state, current: { ...run, gates: [g()] } });
      expect(html).toContain('data-unreviewed-gate="12"');
      expect(html).toContain('details data-diff="12"');
      expect(html).toContain('直接合并');
    });
  });
});

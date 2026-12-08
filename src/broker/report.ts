import type { AgentDTO, EventDTO, ReviewDTO } from '../shared/protocol.js';
import { reliableTokenTotal } from './quota.js';
import type { Store } from './store.js';

const value = (text: string | null | undefined) => text?.trim() || 'None';
const list = (items: string[]) => items.length ? items.map((item) => `  - ${item}`).join('\n') : '  - None';
const eventSummary = (event: EventDTO) => {
  const data = event.data;
  return `- ${event.createdAt}: ${event.type}${Object.keys(data).length ? ` — ${JSON.stringify(data)}` : ''}`;
};

function workerSection(agent: AgentDTO, reviews: ReviewDTO[], store: Store): string {
  const rounds = reviews.filter((review) => review.subjectWorker === agent.id);
  const pr = store.pullRequest(agent.id);
  return `## Worker ${agent.id}

- Role: ${agent.role}
- Provider: ${agent.provider}
- Status: ${agent.status}
- Result: ${value(agent.result)}
- Files:\n${list(agent.resultFiles ?? [])}
- Verification: ${value(agent.resultVerification)}
- Open issues: ${value(agent.resultOpenIssues)}
- Usage: ${agent.usage.turns} turns; ${agent.usage.totalMs ?? 'unknown'} ms; input ${agent.usage.inputTokens ?? 'unknown'}; output ${agent.usage.outputTokens ?? 'unknown'}
- Pull request: ${pr ? `${pr.url} (${pr.state ?? 'unknown'})` : 'None'}

### Review rounds

${rounds.length ? rounds.map((review) => `- Round ${review.round}: ${review.status}${review.verdict ? ` (${review.verdict})` : ''}; reviewer ${review.reviewerAgent ?? review.provider}${review.findings.length ? `; findings: ${review.findings.map((finding) => `${finding.severity}: ${finding.problem}`).join('; ')}` : ''}`).join('\n') : '- None'}
`;
}

/** A stable, human-readable export assembled only from persisted run data. */
export function generateRunReport(store: Store, runId: string): string {
  const run = store.run(runId);
  if (!run) throw new Error(`No run ${runId}`);
  const agents = store.agents(runId);
  const workers = agents.filter((agent) => agent.id !== run.leadAgentId);
  const reviews = store.reviews(runId);
  const events = store.events(runId, Number.MAX_SAFE_INTEGER);
  const mergeEvents = events.filter((event) => event.type === 'merge');
  const lifecycleEvents = events.filter((event) => event.type === 'run_started' || event.type === 'run_ended');
  const policyEvents = events.filter((event) => ['budget_warning', 'provider_warning', 'handoff', 'paused', 'resumed'].includes(event.type));
  const issues = workers.flatMap((worker) => worker.resultOpenIssues?.trim() ? [`${worker.id}: ${worker.resultOpenIssues.trim()}`] : []);
  const followUps = reviews.flatMap((review) => review.status === 'blocked'
    ? review.findings.map((finding) => `${review.subjectWorker}: ${finding.fix}`) : []);
  const used = reliableTokenTotal(run.usage);
  const unprocessed = workers.filter((worker) => worker.writable && worker.status !== 'merged' && worker.worktreePath)
    .map((worker) => `${worker.id}: ${worker.worktreePath}${worker.status === 'ended' ? ' (abandoned; retained for cleanup)' : ''}`);
  const endEvent = lifecycleEvents.findLast((event) => event.type === 'run_ended');
  const endReason = typeof endEvent?.data.reason === 'string' ? endEvent.data.reason : run.endedAt ? 'ended' : 'Not ended';
  return `# CoAgent run ${run.id}

## Run

- Created: ${run.createdAt}
- Ended: ${run.endedAt ?? 'Not ended'}
- Kind: ${run.kind ?? 'planned'}
- End reason: ${endReason}
- Parent run: ${run.parentRunId ?? 'None'}
- Template: ${run.template ?? 'None'}
- Merge strategy: ${run.mergeStrategy ?? 'local'}
- Provider caps: ${Object.keys(run.providerCaps ?? {}).length ? JSON.stringify(run.providerCaps) : 'None'}
- Auto-handoff: ${run.autoHandoffAfterMinutes == null ? 'Off' : `${run.autoHandoffAfterMinutes} minutes`}
- Token budget: ${run.budgetTokens ?? 'None'}
- Reliable token total: ${used ?? 'Unknown'} (input ${run.usage.inputTokens ?? 'unknown'}; output ${run.usage.outputTokens ?? 'unknown'})
- Total usage: ${run.usage.turns} turns; ${run.usage.totalMs ?? 'unknown'} ms

## Plan

${run.kind === 'adhoc' && !store.latestPlan(run.id) ? 'No plan (ad-hoc delegation)' : value(store.latestPlan(run.id))}

${workers.map((worker) => workerSection(worker, reviews, store)).join('\n') || '## Workers\n\nNone\n'}
## Lifecycle

${lifecycleEvents.length ? lifecycleEvents.map(eventSummary).join('\n') : '- None'}

## Merges

${mergeEvents.length ? mergeEvents.map(eventSummary).join('\n') : '- None'}

## Unprocessed worktrees

${unprocessed.length ? unprocessed.map((item) => `- ${item}`).join('\n') : '- None'}

## Budget, caps, pauses and handoffs

${policyEvents.length ? policyEvents.map(eventSummary).join('\n') : '- None'}

## Aggregated open issues

${issues.length ? issues.map((issue) => `- ${issue}`).join('\n') : '- None'}

## Follow-ups

${followUps.length ? followUps.map((followUp) => `- ${followUp}`).join('\n') : '- None'}
`;
}

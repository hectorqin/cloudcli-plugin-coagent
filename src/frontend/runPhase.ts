/** Where a run is in its life, for the tab: an ending run is still `active` in the database but takes no new work. */
import type { RunDTO } from '../shared/protocol.js';

export type RunPhase = 'active' | 'ending' | 'ended';

export function runPhase(run: Pick<RunDTO, 'status' | 'ending'>): RunPhase {
  if (run.status === 'ended') return 'ended';
  return run.ending ? 'ending' : 'active';
}

/** Approvals, messages, End run and End agent are disabled once a run is ending or ended. */
export function controlsLocked(run: Pick<RunDTO, 'status' | 'ending'>): boolean {
  return runPhase(run) !== 'active';
}

export function runPhaseBadge(run: Pick<RunDTO, 'status' | 'ending'>): string {
  const phase = runPhase(run);
  return `<span class="badge b-${phase}">${phase === 'ending' ? 'Ending…' : phase}</span>`;
}

/**
 * Kind badge for a run: an ad-hoc delegation run shows 「委派」 (and 「升级计划审批中」 while its upgrade-to-plan gate is
 * pending) instead of a meaningless "plan none"; a planned run keeps its plan status badge.
 */
export function runKindBadge(run: Pick<RunDTO, 'kind' | 'upgradeStatus' | 'planStatus'> & Partial<Pick<RunDTO, 'status'>>): string {
  const ended = run.status === 'ended';
  if (run.kind === 'adhoc') {
    return `<span class="badge b-adhoc" data-kind="adhoc">委派</span>${!ended && run.upgradeStatus === 'pending'
      ? ' <span class="badge b-pending" data-upgrade="pending">升级计划审批中</span>' : ''}`;
  }
  const rawPlan = ended && run.planStatus === 'pending' ? 'expired' : run.planStatus;
  const plan = String(rawPlan ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  return `<span class="badge b-${plan}" data-kind="planned">plan ${plan}</span>`;
}

export const isAdhoc = (run: Pick<RunDTO, 'kind'>) => run.kind === 'adhoc';

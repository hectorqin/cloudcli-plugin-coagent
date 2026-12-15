import { describe, expect, it } from 'vitest';
import { controlsLocked, isAdhoc, runKindBadge, runPhase, runPhaseBadge } from '../src/frontend/runPhase.js';

describe('run phase in the tab', () => {
  it('an active run marked ending shows "Ending…" and locks the controls', () => {
    expect(runPhase({ status: 'active' })).toBe('active');
    expect(runPhase({ status: 'active', ending: true })).toBe('ending');
    expect(runPhase({ status: 'ended', ending: true })).toBe('ended');
    expect(controlsLocked({ status: 'active' })).toBe(false);
    expect(controlsLocked({ status: 'active', ending: true })).toBe(true);
    expect(controlsLocked({ status: 'ended' })).toBe(true);
    expect(runPhaseBadge({ status: 'active', ending: true })).toBe('<span class="badge b-ending">Ending…</span>');
    expect(runPhaseBadge({ status: 'ended' })).toBe('<span class="badge b-ended">ended</span>');
  });

  it('shows 委派 / 升级计划审批中 for adhoc runs instead of a plan badge', () => {
    expect(runKindBadge({ kind: 'adhoc', planStatus: 'none' })).toBe('<span class="badge b-adhoc" data-kind="adhoc">委派</span>');
    const upgrading = runKindBadge({ kind: 'adhoc', upgradeStatus: 'pending', planStatus: 'pending' });
    expect(upgrading).toContain('委派');
    expect(upgrading).toContain('升级计划审批中');
    expect(upgrading).not.toContain('plan pending');
    expect(runKindBadge({ kind: 'planned', planStatus: 'approved' })).toBe('<span class="badge b-approved" data-kind="planned">plan approved</span>');
    expect(runKindBadge({ kind: 'planned', planStatus: 'expired' })).toBe('<span class="badge b-expired" data-kind="planned">plan expired</span>');
    expect(runKindBadge({ kind: 'planned', status: 'ended', planStatus: 'pending' })).toBe('<span class="badge b-expired" data-kind="planned">plan expired</span>');
    expect(runKindBadge({ kind: 'planned', status: 'ended', planStatus: 'approved' })).toBe('<span class="badge b-approved" data-kind="planned">plan approved</span>');
    expect(runKindBadge({ kind: 'adhoc', status: 'ended', upgradeStatus: 'pending', planStatus: 'pending' }))
      .toBe('<span class="badge b-adhoc" data-kind="adhoc">委派</span>');
    expect(runKindBadge({ planStatus: 'none' })).toContain('plan none');
    expect(runKindBadge({ planStatus: '<x>"' as never })).not.toContain('<x>');
    expect(isAdhoc({ kind: 'adhoc' })).toBe(true);
    expect(isAdhoc({})).toBe(false);
  });
});


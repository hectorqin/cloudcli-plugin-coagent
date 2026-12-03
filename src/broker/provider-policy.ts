import type { PermissionMode, Provider } from '../shared/protocol.js';
import type { Store } from './store.js';
import { ANTIGRAVITY_TOS_WARNING } from './constants.js';

export const PROVIDER_PERMISSION_MODES: Readonly<Record<Provider, readonly PermissionMode[]>> = {
  claude: ['bypassPermissions', 'default', 'acceptEdits', 'plan'],
  codex: ['bypassPermissions', 'acceptEdits'],
  antigravity: ['bypassPermissions', 'default', 'acceptEdits', 'plan'],
};

/** Records the run-scoped warning atomically with worker creation. */
export function markAntigravityWarning(store: Store, runId: string, agentId: string, provider: Provider): boolean {
  if (provider !== 'antigravity' || store.hasEvent(runId, 'provider_warning')) return false;
  store.addEvent(runId, agentId, 'provider_warning', { provider, warning: ANTIGRAVITY_TOS_WARNING });
  return true;
}

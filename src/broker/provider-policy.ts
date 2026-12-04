import type { PermissionMode, Provider } from '../shared/protocol.js';
import { PROVIDER_SPECS, providerSpec } from '../shared/providers.js';
import type { Store } from './store.js';

export const PROVIDER_PERMISSION_MODES: Readonly<Record<Provider, readonly PermissionMode[]>> = Object.fromEntries(
  PROVIDER_SPECS.map((spec) => [spec.id, spec.permissionModes])) as Record<Provider, readonly PermissionMode[]>;

/**
 * Records a provider's ToS warning the first time this run uses it, atomically with worker creation.
 * Returns the warning text to append to the tool result, or null when there is none to show.
 */
export function markProviderWarning(store: Store, runId: string, agentId: string, provider: Provider): string | null {
  const warning = providerSpec(provider).tosWarning;
  if (!warning || store.hasProviderWarning(runId, provider)) return null;
  store.addEvent(runId, agentId, 'provider_warning', { provider, warning });
  return warning;
}

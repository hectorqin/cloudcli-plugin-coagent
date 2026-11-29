/** Minimal shared feature context: dependencies, explicit runtime state, and facade callbacks. */
import type { CloudCli } from './cloudcli.js';
import type { AgentDTO } from '../shared/protocol.js';
import type { GitOps } from './git.js';
import type { Prompts } from './prompts.js';
import type { RuntimeState } from './runtime.js';
import type { Store } from './store.js';

export interface FeatureDeps {
  store: Store;
  cloudcli: CloudCli;
  git: GitOps;
  prompts: Prompts;
  setupInfo?: () => Record<string, string>;
}
export interface FeatureContext {
  deps: FeatureDeps;
  runtime: RuntimeState;
  now: () => number;
  log: (...args: unknown[]) => void;
  call: (name: string, args: unknown[]) => any;
}

/** Lets mechanically moved methods keep `this.foo()` while routing cross-feature calls through the facade. */
export class BrokerFeature {
  [key: string]: any;
  protected declare d: FeatureDeps;
  protected declare now: () => number;
  protected declare log: (...args: unknown[]) => void;
  protected declare backoff: RuntimeState['backoff'];
  protected declare leases: RuntimeState['leases'];
  protected declare waiting: RuntimeState['waiting'];
  protected declare inflight: RuntimeState['inflight'];
  protected declare dispatches: RuntimeState['dispatches'];
  protected declare detached: RuntimeState['detached'];
  protected declare openTurns: RuntimeState['openTurns'];
  protected declare endRunsInProgress: RuntimeState['endRunsInProgress'];
  protected declare finishing: RuntimeState['finishing'];
  protected declare handingOff: RuntimeState['handingOff'];
  protected declare reviewing: RuntimeState['reviewing'];
  protected declare checkingDetached: boolean;
  constructor(protected context: FeatureContext) {
    return new Proxy(this, {
      get: (target, key, receiver) => {
        if (Reflect.has(target, key)) return Reflect.get(target, key, receiver);
        if (key === 'd') return context.deps;
        if (key === 'now') return context.now;
        if (key === 'log') return context.log;
        if (typeof key === 'string' && key in context.runtime) return context.runtime[key as keyof RuntimeState];
        return (...args: unknown[]) => context.call(String(key), args);
      },
      set: (target, key, value, receiver) => {
        if (typeof key === 'string' && key in context.runtime) {
          (context.runtime as unknown as Record<string, unknown>)[key] = value;
          return true;
        }
        return Reflect.set(target, key, value, receiver);
      },
    });
  }
}

export interface BrokerFeature {
  slotHolders(runId: string, except?: string): AgentDTO[];
  uniqueId(prefix: string, taken: (id: string) => boolean): string;
}

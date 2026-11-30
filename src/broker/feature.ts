/** Shared dependency shape for feature-specific contexts; cross-feature callbacks stay typed in each module. */
import type { CloudCli } from './cloudcli.js';
import type { GitOps } from './git.js';
import type { Prompts } from './prompts.js';
import type { RuntimeState } from './runtime.js';
import type { Store } from './store.js';
import type { PullRequestService } from './pull-request.js';

export interface FeatureDeps {
  store: Store;
  cloudcli: CloudCli;
  git: GitOps;
  prompts: Prompts;
  pullRequests?: PullRequestService;
  setupInfo?: () => Record<string, string>;
}

export interface BaseFeatureContext {
  deps: FeatureDeps;
  runtime: RuntimeState;
  now: () => number;
  log: (...args: unknown[]) => void;
}

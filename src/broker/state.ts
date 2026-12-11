/** Read-only state/detail DTO assembly, pagination cursors, and derived history facts. */
import type { PendingTrustPromptDTO, RunDetailDTO, SessionRunDTO, StateDTO } from '../shared/protocol.js';
import type { CloudCli } from './cloudcli.js';
import { historyFacts } from './helpers.js';
import { sameSessionIdentity, type Store } from './store.js';
import { loadTemplates } from './templates.js';

export interface StateDeps {
  store: Store;
  cloudcli: CloudCli;
  setupInfo?: () => Record<string, string>;
  pendingTrust?: () => PendingTrustPromptDTO[];
  needsInputAgents?: () => ReadonlySet<string>;
}

export class StateService {
  constructor(private d: StateDeps) { }

  state(appSessionId: string | null, runId: string | null, beforeEvent: number | null = null, beforeMessage: number | null = null,
    afterEvent: number | null = null, afterMessage: number | null = null, includeArchived = false): StateDTO {
    const { store, cloudcli } = this.d;
    const me = appSessionId ? store.agentByAppSession(appSessionId) : null;
    const showRun = runId ?? me?.runId ?? null;
    const templateRepo = showRun ? store.run(showRun)?.projectPath
      : me ? store.run(me.runId)?.projectPath
        : appSessionId ? cloudcli.sessionByAppId(appSessionId)?.projectPath : null;
    let templates: StateDTO['templates'] = [];
    let templatesError: string | undefined;
    try {
      templates = loadTemplates(templateRepo ?? null).map(({ name, description, source, steps }) => ({ name, description, source, steps }));
    } catch (error) {
      templatesError = (error as Error).message;
    }
    const leadSessions = store.leadSessionIdentities();
    const canManage = (candidate: { id: string; leadAgentId: string }) =>
      sameSessionIdentity(me, leadSessions.get(candidate.id));
    const current = showRun ? this.detail(showRun, beforeEvent, beforeMessage, afterEvent, afterMessage) : null;
    if (current) current.run = { ...current.run, canManage: canManage(current.run) };
    const needsInputSet = this.d.needsInputAgents?.() ?? new Set<string>();
    const needsByRun = new Map<string, number>();
    for (const id of needsInputSet) {
      const a = store.agent(id);
      if (a) needsByRun.set(a.runId, (needsByRun.get(a.runId) ?? 0) + 1);
    }
    const runs = store.runSummaries(50, includeArchived).map((candidate) => ({
      ...candidate,
      needsInputCount: needsByRun.get(candidate.id) ?? 0,
      canManage: canManage(candidate),
    }));
    const sessionRuns = appSessionId ? this.sessionRuns(appSessionId) : [];
    const pendingTrust = this.d.pendingTrust?.() ?? [];
    const trustedCommands = store.listTrustedCommands();
    const cachedCaps = cloudcli.cachedCapabilities?.();
    const capabilities = cachedCaps ? {
      sessionAbort: cachedCaps.sessionAbort === true,
      sessionMessages: cachedCaps.sessionMessages === true,
      needsInput: cachedCaps.needsInput === true,
    } : undefined;
    return {
      setup: {
        apiKeyConfigured: cloudcli.apiKeyConfigured(),
        registration: this.d.setupInfo?.() ?? {},
        autoRegister: store.getJson('autoRegister', true),
        ...(capabilities ? { capabilities } : {}),
      },
      me: me?.id ?? null,
      current, runs, sessionRuns, runsCount: store.runCount(false), archivedRunsCount: store.archivedRunCount(),
      templates, ...(templatesError ? { templatesError } : {}),
      ...(pendingTrust.length ? { pendingTrust } : {}),
      ...(trustedCommands.length ? { trustedCommands } : {}),
      history: showRun ? this.historyCursor(showRun, beforeEvent, beforeMessage) : null,
      ...(showRun ? { revision: store.stateVersion(showRun).revision } : {}),
    };
  }

  stateVersion(appSessionId: string | null, runId: string | null) {
    const me = appSessionId ? this.d.store.agentByAppSession(appSessionId) : null;
    const showRun = runId ?? me?.runId ?? null;
    const sessionRuns = appSessionId ? this.sessionRuns(appSessionId) : [];
    return showRun ? { runId: showRun, ...this.d.store.stateVersion(showRun), sessionRuns }
      : { runId: null, revision: null, sessionRuns };
  }

  private sessionRuns(appSessionId: string): SessionRunDTO[] {
    const runs = this.d.store.runsLedByAppSession(appSessionId);
    const byId = new Map(runs.map((run) => [run.id, run]));
    const phase = (id: string) => {
      let value = 1, current = byId.get(id), guard = 0;
      while (current?.parentRunId && guard++ < 100) { value++; current = byId.get(current.parentRunId); }
      return value;
    };
    return runs.map(({ id, status, archived, createdAt, parentRunId, planStatus, kind, upgradeStatus }) =>
      ({ id, status, archived, createdAt, parentRunId, planStatus, kind, upgradeStatus, phase: phase(id) }));
  }

  detail(runId: string, beforeEvent: number | null = null, beforeMessage: number | null = null,
    afterEvent: number | null = null, afterMessage: number | null = null): RunDetailDTO | null {
    const { store } = this.d;
    const run = store.run(runId);
    const needsInputSet = this.d.needsInputAgents?.() ?? new Set<string>();
    return run ? {
      run,
      agents: store.agents(runId).map((agent) => ({
        ...agent,
        pullRequest: store.pullRequest(agent.id),
        ...(needsInputSet.has(agent.id) ? { needsInput: true } : {}),
      })),
      reviews: store.reviews(runId),
      messages: afterMessage !== null ? store.messagesAfter(runId, afterMessage) : store.messages(runId, 200, beforeMessage),
      gates: store.gates(runId),
      events: afterEvent !== null ? store.eventsAfter(runId, afterEvent) : store.events(runId, 200, beforeEvent),
      facts: historyFacts(store.factEvents(runId), run.leadAgentId),
    } : null;
  }

  private historyCursor(runId: string, beforeEvent: number | null, beforeMessage: number | null) {
    const messages = this.d.store.messages(runId, 200, beforeMessage);
    const events = this.d.store.events(runId, 200, beforeEvent);
    return { beforeMessage: messages.length === 200 ? messages[0].id : null, beforeEvent: events.length === 200 ? events[0].id : null };
  }
}

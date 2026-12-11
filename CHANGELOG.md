# Changelog

All notable changes to this project are documented in this file. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.8.0] - 2026-12-11

### Added

- **Diff inline comments → structured Rework**: pending merge gates in the CoAgent tab now support per-line `+` comments
  in both Unified and Split diff layouts (persisted in page memory across layout toggles and refreshes). Submitting
  **Request changes (N comments)** (`POST /gates/:id/request-changes`) atomically records a human blocking review round,
  rejects the merge gate, and sends structured `ReviewFinding[]` rework directly to the worker.
- **Worktree environment provisioning & pre-gate `verifyCommand`**: reads `<leadRepo>/.coagent/worktree.json` (with
  `<data-dir>/worktree.json` fallback) for declarative `copyFiles` and `symlinkPaths` (strict relative-path + `realpath`
  anti-traversal containment) and optional `setupCommand` / `verifyCommand`. Repo shell commands never run automatically:
  each command requires explicit SHA-256 hash approval in SQLite (`trusted_commands`, via Tab banner & `/trusted-commands`
  endpoints). Trusted `setupCommand` receives `COAGENT_SLOT_INDEX` and rolls back the worktree on failure; `verifyCommand`
  attaches PASS/FAIL/UNTRUSTED badges and output logs to `MergeSnapshot.verification` (and blocks + returns failure output
  to the worker when `verifyRequired: true`).
- **Delivery packer (C4), lightweight & full history handoff (C5a/C5b), and Cross-Run Attention Bar**:
  - `formatInbox()` enforces a 16 KiB UTF-8 total budget (4 KiB normal / 12 KiB gate·system·rework, multi-byte safe),
    folding older ordinary messages into compact index lines readable via `read_inbox(from_id, to_id)`.
  - `handoverTask()` enforces a 16,000 UTF-8 byte cap with `untrustedBlock` wrapping; on CloudCLI hosts supporting
    `sessionMessages`, `handoff_agent` embeds a deterministic 16 KiB transcript excerpt (first-turn anchor + newest turns
    + omitted middle summary) and falls back unconditionally to C5a on any failure.
  - Compact Cross-Run Attention Bar below the global header surfaces pending gates, paused, error, and `Needs you` counts
    across active runs with click-to-jump navigation.
- **CloudCLI fork `1.37.12-coagent.19` patch (`patches/0037`) & C3 plugin consumers**:
  - Generic Agent API additions: `sessionAbort`, `sessionMessages`, and `needsInput` capabilities; `POST /api/agent/sessions/:id/abort`
    (idempotent); `GET /api/agent/sessions/:id/messages` (strictly filtered visible text + optional `includeToolSummary=1`,
    tail-paginated); `needsInput` / `pendingApprovalCount` on `GET /api/agent/sessions/:id`.
  - **Quiet abort**: `end_agent` (optional `abort`, default `true` when supported), `endRun`, and Tab/Session Tree
    **Stop turn / Abort & End** controls (`POST /agents/:id/abort`) abort running worker turns without waking the lead with
    redundant abort notices, degrading gracefully on vanilla CloudCLI.
  - **C6 "Needs You"**: tracks native permission prompts on running workers, highlights them in the Attention Bar, Session
    Tree, and Agent Drawer, and wakes `wait_for_agents` early so the lead can notify the user.
  - **Flexible Delegation Phase 2 (`A2`: `read_session` / `send_to_session`)**: cross-session reading (`view: 'result' | 'messages'`,
    16 KiB `untrustedBlock`) and queued sending backed by SQLite `external_outbox` (409 queueing, ≤50 msgs / ≤256 KiB per
    recipient, 6h expiry `undeliverable`). Strictly rejects workers, self, and active broker agents, and requires either the
    target session ID/URL in the caller's latest user message or explicit approval via a `session_access` confirmation gate.
  - Prepared standalone upstream PR branches in `cloudcli-fork`: `pr/child-sessions-backend` and `pr/plugin-input-completions`.

### Changed

- Schema v17–v18 (keeping `PROTOCOL_VERSION = 1`): v17 adds `pull_requests.observed_head_sha` (backfilling and stripping
  legacy `{ __coagentObservedHeadSha }` markers from `checks`) and `trusted_commands`; v18 adds `external_outbox` and
  supports `session_access` gates.
- Cleaned up v0.6 leftovers: missing `gh` `headRefOid` no longer masquerades as matching `headSha` to auto-mark PRs merged;
  deduplicated `canManageRun` into `Store.canManageRun`; switching `template` in `submit_plan` resets undeclared
  `autoReview` / `mergeStrategy` to defaults instead of carrying over the prior template's settings.

## [0.7.0] - 2026-12-10

### Added

- Flexible delegation (`delegate` tool, Phase 1 — see `docs/FLEXIBLE-DELEGATION.md`):
  - Any CloudCLI Claude, Codex, or Antigravity session can delegate a read-only (`helper`, default) or writable
    (`write: true` / `coder` / `tester`, isolated git worktree) task in one call without writing a plan or waiting for
    plan approval. The first `delegate` creates a lightweight **ad-hoc run** with a compact lead prompt and keeps
    `PROTOCOL_VERSION = 1` for backward compatibility with running shims.
  - Default provider resolution picks an explicit provider, `delegateDefaultProvider` / `roleProviders`, another
    available (non-paused, uncapped) provider different from the caller, and finally the caller itself, failing fast
    with available alternatives when a target provider is paused or capped.
  - Per-message delivery policy (`notify: 'each' | 'none'` in ad-hoc runs, `'batch'` in planned runs): `each` results
    deliver individually without flushing queued `batch` results; `none` stays silent in the tab and inbox for on-demand
    retrieval.
  - Idempotent `delegation_requests` keyed by a shim-generated `request_id`, bound to over-budget approval gates so
    approval spawns the helper exactly once (with crash recovery) and `wait: true` chains cleanly into `wait_for_agents`
    for both inline-approval (Claude) and tab-approval clients.
  - Persistent `adhoc_idle_since` auto-end (default 120 minutes, configurable via `adhocIdleMinutes`, alongside
    `adhocBudgetTokens` and `delegateDefaultProvider`), plus in-place upgrade (`submit_plan` enters `upgrade_pending`,
    commits `planned` on approval and clears old ad-hoc budget overrides, or rolls back to `adhoc` on rejection).
  - Unreviewed ad-hoc merge gates: writable ad-hoc helpers can enter `request_merge` without a prior `request_review`;
    the gate shows the full diff, flags “unreviewed” and dirty lead working trees, and offers both **Merge directly**
    and **Send to `<provider>` for review** (`POST /gates/:id/review`).
  - Auto-invocable `coagent-delegate` skill (`skills/coagent-delegate/SKILL.md`) for natural-language delegation and
    line-start `#claude`, `#codex`, `#agy` / `#provider:model` prefixes, registered alongside `/coagent` for Claude,
    Codex, and Antigravity (`skillDir` added for Antigravity).
  - CoAgent tab **Session Tree** view (`Lead → helper/worker → reviewer`) with collapse/expand, delivery badges, token
    usage, and quick open/stop/abandon actions; ad-hoc run grouping and permission-checked batch archive; plus
    `manifest.json` `inputCompletions` and `getInputCompletions` export for line-start `#provider` and `#provider:model`
    autocomplete.
- Antigravity sessions can act as leads, with a once-per-run ToS warning and a 7200-second global MCP tool timeout so
  long-running calls such as `wait_for_agents` are not cut off by agy's three-minute default.
- Antigravity CLI (`agy`) worker support (`provider: 'antigravity'`) for `spawn_agent` and `handoff_agent`, with
  per-worker `model`, `permissionMode` (`bypassPermissions`, `default`, `acceptEdits`, `plan`), and `effort` options.
- Antigravity worker guardrails: default concurrency cap of 1, global per-provider enable/disable controls in the tab,
  and a once-per-run notice when spawning an Antigravity worker.
- MCP shim registration in `~/.gemini/config/mcp_config.json` (marked with `COAGENT_MCP_OWNER`, preserving existing
  entries with a one-time backup) and caller identification via `_meta["antigravity.google/conversation_id"]` before
  Codex and Claude session fallbacks.
- Per-turn Antigravity `session/prompt` token usage counted toward worker totals and `budget_tokens`, while excluding
  `usage_update` context snapshots.
- CloudCLI fork `1.37.11-coagent.8` patches (`patches/0009`–`0012`) for the generic ACP runtime, Antigravity preset, and
  CloudCLI UI provider support.
- CloudCLI fork `1.37.11-coagent.11` patches (`patches/0025`–`0026`): a subscription usage panel on the Settings
  account page. Claude plan limits are read through the Agent SDK's `/usage` data (the CLI keeps the login token) and
  updated from chat `rate_limit_event`s; Codex limits come from `codex app-server`. Both show per-day and per-model
  token statistics from this host's transcripts.
- CloudCLI fork `1.37.11-coagent.12` patches (`patches/0027`–`0028`): Antigravity plan limits and AI credits in the
  usage panel, read with agy's read-only `/usage` and `/credits` print-mode commands (no model turn), plus token
  statistics from CloudCLI's ACP transcripts. The agy sign-in probe now deletes the empty conversation it used to
  leave behind on every check.
- CloudCLI fork `1.37.11-coagent.13` patch (`patches/0029`): the update check ignores the fork's version suffix, so a
  `1.37.11-coagent.N` build no longer shows "update available" for upstream `v1.37.11`.
- CloudCLI fork `1.37.11-coagent.14` patches (`patches/0030`–`0032`): ACP providers are assembled from one
  `AcpProviderDefinition` (binary lookup, sign-in probe, model cache, sessions, MCP and skills come from a shared ACP
  layer), so another ACP harness needs only a definition. Antigravity behaves as before.
- CloudCLI fork `1.37.12-coagent.16` patch (`patches/0033`): model pickers list each CLI's own models instead of a
  fixed catalog: `agy models` for Antigravity (a fresh start no longer offers only the default model), `codex debug
  models` for Codex, and the Agent SDK's `supportedModels()` (no prompt, `persistSession: false`) for Claude. Listings
  are cached for 5 minutes and fall back to the built-in catalogs when they fail.
- CloudCLI fork `1.37.12-coagent.17` patches (`patches/0034`–`0035`): generic composer `inputCompletions` plugin
  extension point (`getInputCompletions` + `host.listProviders()` using cached CLI model catalogs) and sidebar child
  session tree enhancements (child count badges, collapsed running-child indicator, and quick archive on idle children).
- CloudCLI fork `1.37.12-coagent.18` patch (`patches/0036`): launch the resolved `agy` CLI (`--conversation` resume,
  per-provider isolated bypass toggle) in Antigravity terminal sessions instead of falling back to `claude`, and fall
  back unknown providers to a plain shell.
- Provider registry (`src/shared/providers.ts`): caller identification, permission modes, usage shape, default caps,
  ToS warnings and MCP/skill registration come from one spec per provider (see `docs/HARNESSES.md`).

### Changed

- Schema v15–v16: v15 adds `model`, `permission_mode`, and `effort` to `agents`; v16 adds `runs.kind`,
  `runs.upgrade_status`, `runs.adhoc_idle_since`, `agents.writable` (replacing hardcoded `READONLY_ROLES` checks),
  `agents.result_delivery_policy`, `agents.reply_to_agent_id`, `messages.delivery_policy`, and `delegation_requests`.
- Extracted shared `SpawnService` (`src/broker/spawn.ts`) for `spawn_agent`, `delegate`, and budget-approved spawns.
- `scripts/check-release.mjs` and `scripts/smoke-install.sh` also validate `skills/coagent-delegate/SKILL.md` and
  `manifest.json` `inputCompletions`.

## [0.6.0] - 2026-12-01

### Added

- Plan templates. Templates are Markdown files with frontmatter, found in three places: the repo's
  `.coagent/templates/`, the user's `<data dir>/templates/`, and three built-ins (`standard-pipeline`, `feature-pair`,
  `bugfix`). A repo template overrides a user template, which overrides a built-in of the same name.
  `list_templates` works before a run exists. `submit_plan(template)` applies the template's defaults for steps,
  `auto_review`, `max_rounds`, `merge_strategy`, budget and auto-handoff; explicit arguments win. A malformed template
  file is reported in the tab and does not break it.
- Quota policy (no dollars):
  - Per-provider concurrency caps, set globally (`providerCaps` / `COAGENT_PROVIDER_CAPS`) or per run
    (`submit_plan(provider_caps)`). Caps limit both admission (spawn, handoff, reviewer) and turn delivery. Paused
    workers do not count toward a cap.
  - Optional `auto_handoff_after_minutes` hands a worker paused on a usage limit to the other provider. It is off by
    default, never uses a budget approval, and reports failures once, with backoff.
  - A run-level soft token budget (`budget_tokens`) counts only reliably reported tokens. It warns once at 80%. At
    100%, each new spawn or handoff needs a one-shot user approval; running workers are never stopped.
- Run archive and reports. An ended run can be archived from the tab or with `archive_run`. Archiving finishes the
  safe cleanup under the repository lock, hides the run unless **Show archived** is on, and stores a Markdown report
  (plan, workers, results, review rounds, merges/PRs, usage, quota events, open issues). Download the report from the
  tab or fetch it with `get_run_report`. Unarchive restores visibility only.
- New phases. `submit_plan(continue_from, carry_over)` ends the current run and opens a linked child run in one step.
  The new plan starts with a "Previous phase" context block. Carried workers, including paused ones, keep their
  sessions, worktrees and auto-resume; the response lists which workers were carried and which were ended. The tab
  groups runs by phase chain.

### Changed

- PR strategy:
  - An open PR can be updated to a newly reviewed head after rework, with a fast-forward push and an idempotent retry.
  - A closed PR leads to a new PR. A merged PR blocks only while the reviewed head is still the merged head.
  - Head drift is recorded, and the error gives a recovery path that works.
- Merge gates record the lead's branch and expire if it changes, for both strategies.
- Resubmitting a plan keeps an explicit budget and auto-handoff setting unless a template change or explicit argument
  replaces them.
- Schema v14: v12 adds templates, v13 adds quota and budget, v14 adds archive, reports and phases.

## [0.5.0] - 2026-11-30

### Added

- PR-first merging: a `local | pull_request` merge strategy. Set it per run with `submit_plan(merge_strategy)` or per
  request with `request_merge(merge_strategy)`; `local` stays the default. When approved, `pull_request` pushes the
  exact reviewed SHA and opens a PR with `gh`, or reuses an open PR for the same base. The remote base must already
  contain the reviewed merge base. CoAgent records the remote, PR URL and number, head SHA and base, and never merges
  remotely by itself. The lead tool `pr_status` and the tab show CI checks and merge state. A PR merged remotely marks
  the worker merged and cleans up its worktree, under the repository lock and only for an idle worker whose head is
  unchanged. A worker with an open PR cannot be merged locally or published a second time.
- End run confirmation lists the workers it will stop (active, and paused on a usage limit with their resume time),
  and warns that paused workers will not auto-resume.

### Changed

- Only one broker can use a database at a time. Each start goes through a pre-migration election backed by a lock
  file and a `broker_lease` row with a heartbeat. A second broker (for example a duplicate respawn) refuses to start
  while a live owner holds the lease. A stale lease (owner killed with `kill -9`, or PID reuse) is taken over safely,
  and a broker whose CloudCLI host has gone away releases its lease and exits. SQLite triggers fence every business
  table, and git and remote side effects recheck ownership.
- Persisted operations: messages move through queued, dispatching and acked, and are acked once CloudCLI accepts the
  turn. A broker restart no longer redelivers results the lead has already handled. Spawn and handoff record their
  worktree operations, so recovery cleans up only what they created. Ambiguous cases are kept for inspection rather
  than deleted.
- Schema v11: v10 adds the merge strategy and pull requests, and v11 adds the lease and operations. The database is
  backed up before migrating, except on a fresh install.
- The MCP shim survives a broker restart. It re-reads the runtime file and retries for up to 60 s
  (`COAGENT_BROKER_RETRY_MS`), only when the request certainly did not reach the broker. Its progress notifications
  increase monotonically per request.

### Fixed

- The "workers finished" notification fired for waits that were already satisfied on their first poll.
- After switching runs, or reopening a run that had grown since it was last viewed, the timeline loaded stale or
  partial pages, and **Load older** could skip rows.

## [0.4.0] - 2026-11-29

### Added

- Child sessions: on hosts whose `GET /api/agent/capabilities` reports `childSessions: true` (CloudCLI fork), a
  worker's first turn sends `parentSessionId` (the lead's app session id, else its provider id), so worker sessions
  nest under the lead in the sidebar. Never sent on continuation turns, for the lead, or when the capability is missing
  or unknown.
- Review as a protocol step: `request_review(worker, focus?, provider?)` spawns a reviewer on the other provider (with
  a quota-aware fallback) against the worker's snapshotted HEAD; the reviewer answers with
  `report_review(verdict, findings)`. Blocking findings go back to the worker as rework automatically;
  `auto_review` / `max_rounds` (default 3) repeat rounds without the lead. `request_merge` refuses unless the latest
  review passed for the current HEAD (uncommitted changes count), or `skip_review` is given with a reason recorded in
  the merge gate. Testers that change only test files are exempt. Review rounds show on worker lanes and merge cards.
- Result summaries: `report_result` takes a ≤1000-char `summary` plus `details`, `files`, `verification` and
  `open_issues`. Waits and inbox delivery carry only the summary (a typical wait result shrank from ~14.5 KB to
  ~0.3 KB); the new lead tool `get_result(worker, part?)` and the tab fetch the full text on demand.
- `list_agents` hides merged and ended agents by default (`include_finished: true` lists them). Read-only workers end
  automatically after reporting and reopen when sent rework.
- Tab: attention counts in the header and opt-in browser notifications for pending gates, paused/failed workers and
  finished waits; `/state` history is paged (newest 50 runs, 200 rows per page) with **Load older**.
- Timeline at scale: finished lanes fold to one-line summaries (remembered per run), reviewer lanes nest under their
  subject and handoff successors under their predecessor, and a toolbar filters by activity, provider, role and id.
- `GET /state/version`: the tab polls a cheap revision and fetches full state only when it changes; polling backs off
  while the tab is hidden.
- Hermetic end-to-end suite (`npm run test:e2e`, also in CI): the real shim, broker and SQLite against a fake CloudCLI
  and real git worktrees, covering review and merge, rework, quota auto-resume, SIGKILL recovery and 409 retries.

### Changed

- Database schema is versioned with `PRAGMA user_version` (append-only steps, now v9), with hot-path indexes. A
  database from a newer CoAgent is refused instead of being modified. Same-version drift repair no longer takes a
  backup.
- The broker is split into typed modules behind the unchanged `Broker` facade (state, delivery, review, merge,
  lifecycle, turns, tool router), with in-memory coordination in one `RuntimeState`. No behavior change.

### Known limitations

- Two broker processes against the same database are not mutually excluded (planned for v0.5).

## [0.3.0] - 2026-11-26

### Added

- Workers that hit a provider usage or rate limit are `paused` (not failed) until the announced reset time (UTC when no
  timezone is given; configurable `quotaBackoffMinutes` otherwise), then resumed automatically in the same session.
  The pause survives restarts, keeps the worker's slot, and is cancelled by `end_agent`. `wait_for_agents` returns
  early once on a pause.
- Tab drawer and chat-card **Resume** for failed/interrupted workers, plus **Resume now** / **Cancel auto-resume** for
  paused ones (`POST /agents/:id/resume`, `POST /agents/:id/cancel-resume`).
- `handoff_agent(worker, provider, note?)`: moves a stopped worker's job to a new worker on another provider. A writer's
  new worktree starts at the old branch with its uncommitted and untracked changes carried over and verified. The
  timeline shows the handoff as an arrow between lanes. It is refused unless CloudCLI confirms the worker's session
  is idle (checked again before the switch), and when a submodule holds work that cannot be carried over.
- Turn outcomes follow CloudCLI's terminal `complete` event: an intermediate error event no longer fails a turn that
  completed, and only the run's terminal failure can be classified as a quota/rate limit by generic wording.
- A shared `/coagent` (Claude) / `$coagent` (Codex) skill, safely installed and removed alongside MCP registration.
- Crash recovery with leased message delivery and session-status-aware detached worker recovery.
- Merge review snapshots with immutable worker/lead commits, file statistics, and bounded unified diffs.
- Hardened loopback HTTP handling, setup nonces, data-file permissions, structured redacted logs, and diagnostics.
- Release CI, production-install smoke testing, version/manifest validation, migration backups, and uninstall controls.
- Token and time visibility per worker and per run (`turns` table; context snapshots vs per-turn usage, unknown shown
  as "—", never dollars).
- GitHub-style merge diff (diff2html + highlight.js): file list with +/− bars, collapsible files, Unified/Split toggle,
  dark/light themes; loaded lazily and kept mounted across tab redraws.
- Post-merge cleanup: archive/delete a writer's worktree project or a read-only worker's session, bulk archive and
  delete-merged-branches when a run ends (needs the fork's plugin project/session actions; a sidebar hint otherwise).
- `end_agent`, and an end-to-end acceptance script (`scripts/e2e.mjs`) with a browser checklist (`docs/ACCEPTANCE.md`).

### Changed

- Run-scoped worktree/branch identities and safer worker capacity/termination behavior improve reliability.
- Registration and configuration failures are visible through the tab and diagnostics.
- "Waiting on agents" cards show only the workers that wait targets; others are folded away.
- Ending a run is a persisted stop barrier serialized with merges; a merge gate is approved only when the merge lands
  (otherwise `failed`); runs stuck in "Ending…" are shown and retried.

## [0.2.0]

### Added

- Swimlane timeline for agents, messages, events, and gates.
- Inline plan and merge approvals, including MCP elicitation for supported Claude sessions.
- Long-polling `wait_for_agents` orchestration.
- Live CoAgent chat tool cards through CloudCLI's optional `toolRenderers` extension.

## [0.1.0]

### Added

- Initial CloudCLI plugin with a SQLite broker, MCP shim, Claude/Codex workers, git worktrees, and plan/merge gates.


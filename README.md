# CoAgent for CloudCLI

Multi-agent collaboration as a [CloudCLI](https://github.com/siteboon/claudecodeui) plugin: any Claude, Codex or Antigravity session
can become a **lead** that plans, spawns worker sessions (each writer in its own git worktree), exchanges messages with
them, and merges their branches. The user approves the plan and every
merge in the CoAgent tab.

![CoAgent walkthrough: plan approval, worker cards, timeline, merge approval with diff, cleanup](docs/demo.gif)

```
 lead session ──MCP──▶ coagent shim ──HTTP──▶ broker (plugin server, SQLite)
     ▲                                          │  POST /api/agent (API key)
     └──────── inbox delivery / new sessions ◀──┘──▶ worker sessions (claude | codex | antigravity)
```

## How it works

- **MCP shim** (`dist/mcp-shim.js`) is registered user-wide for Claude (`claude mcp add -s user`), Codex
  (`~/.codex/config.toml`) and Antigravity (`~/.gemini/config/mcp_config.json`). It identifies the calling session
  without trusting the model, in this priority order: Antigravity's `_meta["antigravity.google/conversation_id"]`,
  Codex's `x-codex-turn-metadata.thread_id`, then Claude's `CLAUDE_CODE_SESSION_ID`.
- **Broker** (`dist/server.js`) is the plugin server. It holds runs, agents, messages and gates in
  `~/.cloudcli-coagent/coagent.db`, starts and continues sessions through CloudCLI's Agent API, and delivers queued
  messages when a recipient is idle (retrying on 409).
- **Tab** (`dist/index.js`) shows the run the current session belongs to (or all runs): agents, messages, and
  pending plan/merge approvals.

Tools: `list_templates`, `submit_plan`, `archive_run`, `get_run_report`, `spawn_agent`, `delegate`, `wait_for_agents`, `send_message`, `read_inbox`, `report_result`, `request_review`,
`report_review`, `request_merge`, `pr_status`, `get_result`, `end_agent`, `handoff_agent`, `list_agents`. Worker reports keep a compact
summary in ordinary delivery; `get_result` fetches full details on demand. With a Claude lead, plan and merge approvals
appear as a form in the lead's chat (MCP elicitation), and
`wait_for_agents` keeps the call open until the workers are done, so delegation reads like native subagents. With the
CloudCLI fork's `toolRenderers` extension point, these calls render as live worker cards.
Protocol prompts live in `prompts/` and are read fresh on every use.

Plan templates are Markdown files with strict YAML frontmatter and a plan skeleton body. Built-ins live in `templates/`;
users can add `<data-dir>/templates/*.md`, and a lead repository can add `.coagent/templates/*.md`. Repository templates
override user templates, which override same-named built-ins. Use `list_templates`, then pass `template` to
`submit_plan`; explicit review/round/merge arguments override its defaults and optional plan text is appended to its body.
Template `budget` and `auto_handoff_after_minutes` defaults populate the corresponding run controls; explicit submit
arguments win. A plain resubmit keeps the selected template and explicit budget/auto-handoff settings; supplying a new
template or explicit controls overrides them.
Template discovery does not start a run. Invalid templates are rejected by planning tools; the tab remains usable and
shows the validation error. Inline YAML comments are not part of the supported frontmatter subset; quote strings containing `#`.

Use `submit_plan(continue_from: run_id, carry_over: [...])` to end the current phase and atomically open its child
phase. The plan gets a generated Previous phase context block and inherits template/quota settings. Only paused workers
and unmerged writers with worktrees may be carried; their sessions, worktrees, branches, and auto-resume are preserved.

Ended runs can be archived from the tab or with `archive_run`. Archiving stores a downloadable Markdown report and
cleans only safe merged worktrees/branches; host-supported worker-session archival runs from the tab. Archived runs are
hidden unless **Show archived** is enabled. Unarchive restores visibility only. `get_run_report` also generates an
ended run's report on demand.

Merge strategy defaults to `local`: approval merges the exact reviewed snapshot into the lead's checked-out branch.
Pass `merge_strategy: "pull_request"` to `submit_plan` to make it the run default, or to `request_merge` for one request.
PR approval publishes (but never remotely merges) the reviewed SHA: CoAgent pushes the worker branch, uses authenticated
`gh` to create or reuse a PR into the lead's current branch, and records its URL, number, head, base, and remote. Use
`pr_status` or “Refresh PR status” in the tab to refresh checks and GitHub mergeability/state. Once GitHub reports the PR
merged, the worker becomes merged and its worktree is cleaned up.

`submit_plan` also accepts optional run controls: `provider_caps: { claude?, codex?, antigravity? }`,
`auto_handoff_after_minutes`, and `budget_tokens`. Provider caps count only workers currently starting/running (including
detached live turns); idle, reported, finished, and paused workers do not count. Missing caps are unlimited unless the
global `providerCaps` setting (or `COAGENT_PROVIDER_CAPS` JSON for a manually launched broker) supplies one.
Antigravity defaults to one concurrent worker; an over-cap spawn/handoff is rejected (not queued) and should be retried
after `wait_for_agents`. The tab can disable any provider globally; disabled providers reject new spawn/handoff calls.
`spawn_agent` and `handoff_agent` accept per-worker `model`, `permissionMode`, and `effort`. Reviews
fall back to another available provider when possible. Rework/resume messages remain queued while another turn fills that
provider's cap. Auto-handoff is off by default; when enabled, a worker paused on a usage limit for the configured time
is handed to another available, uncapped provider unless it has a pending merge gate. An automatic handoff never
opens or consumes a budget approval; above budget it waits for a manual handoff. A failed automatic handoff tells the
lead once and backs off for 30 minutes before retrying the same pause episode.

The soft token budget counts the reliable summable unit CloudCLI exposes: Codex and Antigravity per-turn input plus
output tokens for broker-run turns. Claude token events are context snapshots and are deliberately excluded. At 80% the lead
and tab get a one-time warning. At 100%, each new `spawn_agent` or `handoff_agent` needs a budget gate approval; that
approval permits exactly one spawn. It is consumed atomically with agent creation, so a failed spawn/handoff can be
retried without another approval. Changing `budget_tokens` clears old one-shot approvals and expires pending budget
gates, since they referred to the previous limit; `submit_plan` reports which gates expired. Existing workers keep
running and no dollar estimates are shown.

Permission modes are validated before worker creation: Claude and Antigravity accept `bypassPermissions`, `default`,
`acceptEdits`, and `plan`; Codex accepts only `bypassPermissions` and `acceptEdits`. Antigravity `usage_update` events
are context snapshots and never enter token sums; only the final per-turn `session/prompt` bill is accumulated.

## Install / Upgrade / Uninstall

CloudCLI requires Node.js 22.13 or newer for CoAgent's `node:sqlite` database.

To install, open CloudCLI **Settings → Plugins**, choose the git URL option, and enter this repository's URL. CloudCLI
clones the repository into `~/.claude-code-ui/plugins/`, runs `npm install`, and then runs `npm run build`. Open the new
CoAgent tab, create an API key under **Settings → API Keys**, paste it into the tab, and save it. The broker registers
the MCP shim and CoAgent skill automatically; the tab also has explicit **Register MCP + skill** and
**Unregister MCP + skill** actions. **Unregister MCP + skill** also turns automatic registration off, so a restart does
not re-register; **Register MCP + skill** turns it
back on. The tab header shows the current setting.

To upgrade, use the plugin update action in **Settings → Plugins**. CloudCLI fast-forwards its shallow clone of the
repository's default branch; its URL installer does not select tags. CoAgent backs up an older database immediately
before schema migration and keeps the five newest snapshots under `~/.cloudcli-coagent/backups/`. Its state directory
is outside the cloned plugin, so reinstalling does not erase runs.

The backup runs before the broker reports ready, and CloudCLI stops a plugin that is not ready within 10 seconds. Each
backup's duration and size are logged. If the database is larger than 512 MiB the broker refuses to start rather than
risk being killed mid-copy, and the error says what to do: copy `~/.cloudcli-coagent/coagent.db` somewhere safe, then
`touch ~/.cloudcli-coagent/skip-next-backup` and restart the plugin. That marker skips the backup once and is deleted
when used. (`COAGENT_SKIP_BACKUP=1` does the same when you start `dist/server.js` yourself; CloudCLI does not pass
custom environment variables to plugins.)

The MCP shim waits up to 60 seconds for the broker to respawn after a restart. Set `COAGENT_BROKER_RETRY_MS` on the
shim process to change that limit in milliseconds; this is mainly useful for tests and manually launched shims.

CoAgent writes the following user-level state:

- `~/.claude.json`: `mcpServers.coagent`, managed through `claude mcp add-json -s user` / `claude mcp remove -s user`.
- `~/.codex/config.toml`: `[mcp_servers.coagent]` (the original file is backed up once as `config.toml.coagent.bak`).
- `~/.gemini/config/mcp_config.json`: `mcpServers.coagent` for Antigravity. CoAgent preserves all other entries and
  marks its entry with `env.COAGENT_MCP_OWNER = "cloudcli-coagent"`; registration and unregistration skip an unmarked
  same-name entry. Its `timeoutSeconds: 7200` lets long-running calls such as `wait_for_agents` outlive agy's
  three-minute default. The original file is backed up once as `mcp_config.json.coagent.bak`.
- `~/.claude/skills/coagent/SKILL.md` and `~/.claude/skills/coagent-delegate/SKILL.md`: the Claude `/coagent` and
  auto-invocable quick-delegation skills.
- `~/.agents/skills/coagent/SKILL.md` and `~/.agents/skills/coagent-delegate/SKILL.md`: the shared Codex/Antigravity
  skills (CloudCLI, Codex and Antigravity discover this global source).
- `~/.cloudcli-coagent/`: the database, migration backups, runtime discovery file, and broker log.

Skill directories include a `.coagent-owned` marker. `SKILL.md` is managed content, so edits to it are overwritten on
registration. Delete `.coagent-owned` to take ownership: future registration and unregistration then report
`skipped: user-managed skill` and leave the directory untouched. Existing unmarked user-authored skills are likewise
left untouched. Unregistration removes only the managed `SKILL.md` and marker, preserving other files in the directory.

To uninstall safely, first click **Unregister MCP + skill** in the CoAgent tab. Then remove the plugin in **Settings → Plugins**.
If the tab is no longer available, run `claude mcp remove -s user coagent` and remove only the
`[mcp_servers.coagent]` section from `~/.codex/config.toml`. From `~/.gemini/config/mcp_config.json`, remove only
`mcpServers.coagent` when its `env.COAGENT_MCP_OWNER` is `cloudcli-coagent`. You may also remove
`~/.claude/skills/coagent/`, `~/.claude/skills/coagent-delegate/`, `~/.agents/skills/coagent/`, and
`~/.agents/skills/coagent-delegate/` if their `.coagent-owned` marker is present. Never remove
an unmarked directory, because it belongs to the user. You can also delete the one-time
`~/.codex/config.toml.coagent.bak` and `~/.gemini/config/mcp_config.json.coagent.bak` after confirming the remaining config is correct. Finally, after preserving anything
you need, delete `~/.cloudcli-coagent/` to remove all run data and backups. Restart existing Claude and Codex sessions
so their tool lists are refreshed.

For development, run `npm install && npm test && ./scripts/dev-install.sh`. CloudCLI ignores symlinked plugin folders,
so the script copies the build into `~/.claude-code-ui/plugins/cloudcli-coagent` and restarts the broker.

## Compatibility

| CloudCLI | What you get |
|---|---|
| 1.37.9 – 1.37.10 | Core workflow and the CoAgent tab. Tool calls show as plain rows; handoff and worktree removal stay conservative because the session status is unknown. |
| **1.37.11 and newer** | Adds live chat tool cards (`toolRenderers`, upstream #1862) and session-status-aware recovery, handoff and cleanup (`GET /api/agent/sessions/:id`, upstream #1863). |
| Fork `coagent/v1.37.12-coagent.18` at https://github.com/hectorqin/claudecodeui | Also sidebar grouping of worktree projects (pending upstream #1861) and one-click archive/delete of worker projects and sessions (upstream #1880), worker sessions nested under the lead in the sidebar with child counts, collapsed running indicators and quick archive on idle children (`childSessions` capability), the generic ACP provider with the Antigravity (`agy acp`) preset and `agy` terminal launch (see `docs/ANTIGRAVITY.md`), a subscription usage panel on the Settings account page, CLI-backed dynamic model pickers (`agy models`, `codex debug models`, Claude SDK `supportedModels()`), and the `inputCompletions` plugin extension point powering line-start `#provider` / `#provider:model` composer autocomplete. |

Unsupported hosts fall back to their normal tool-call display; none of the enhancements is required for the core
workflow.

## Use

**Quick delegation (ad-hoc, no plan needed):** in any CloudCLI Claude, Codex or Antigravity session, start a message with
`#claude`, `#codex`, `#agy` (or `#provider:model`, e.g. `#codex:gpt-5.5`), or ask directly (e.g. “have codex review
this file”). The session calls `delegate` to open a lightweight ad-hoc run (read-only `helper` by default, or isolated
worktree with `write: true`). Results arrive when your chat is idle (or stay silent with `notify: "none"`), writable
helpers can merge directly or be sent for cross-provider review from the merge gate, and `submit_plan` upgrades an
ad-hoc run in place when formal multi-stage work is needed. With fork `coagent.17+`, typing `#` at the start of the
composer opens live provider and model autocomplete.

**Planned multi-agent runs:** invoke `/coagent <task>` in Claude or `$coagent <task>` in Codex or Antigravity. The session
calls `submit_plan` and becomes the lead. You can also ask it to “plan this and delegate it to sub-agents.” Approve the
plan in the CoAgent tab; workers appear there; approve merges in the tab when the lead requests them. Codex and
Antigravity cannot approve these gates inline in chat.

For an Antigravity lead, use the “skip permissions” (`bypassPermissions`) mode when practical. Agy requests permission
for every MCP tool call and its configuration cannot pre-approve them, so otherwise every CoAgent call—including
`wait_for_agents`—needs manual approval.

The globally discovered skill may also appear in plain Claude Code or other hosts, but CoAgent runs require its MCP
tools and therefore work only in CloudCLI Claude, Codex or Antigravity sessions. If `submit_plan` is unavailable, the
skill stops and explains this requirement.

## Usage limits, resuming and handoff

When a worker's turn fails on a provider usage or rate limit (for example Codex's “You've hit your usage limit … try
again at 7:13 PM” or Claude's “You've hit your 5-hour limit · resets 7:10pm (UTC)”, or, when it is how the run itself ended, a generic rate limit / HTTP 429; an intermediate tool error that merely
mentions a 429 does not count), the broker does not mark it `error`. It marks it **paused** until the announced reset time. A time with no timezone is
taken as UTC; named zones are resolved for the reset date, so DST changes are honored. When the text has no readable
time, or one more than 7 days away, the broker waits a configurable backoff (at most 7 days): `quotaBackoffMinutes` in
`PUT /config`, 30 minutes by default. The lead gets “`<id>` paused (usage limit), auto-resume at `<time>`”, and
`wait_for_agents` returns early once with the same news. When the time comes, the broker resumes the **same worker in
its own session**. If CloudCLI had already accepted the cut-off turn, the worker also gets one message: “Your previous
turn was interrupted (…). Check your worktree state (git status / git diff) and continue the task.” That message is
never repeated: if the resumed turn hits the limit again, the worker is simply paused again with a new time. A paused
worker keeps its general worker slot, but does not consume its provider's concurrency cap. Messages to it wait for the resume. `end_agent` cancels the resume. The pause survives
broker restarts.

Other failures are still not retried automatically. The CoAgent tab drawer and the wait/spawn chat cards offer
**Resume** for failed or interrupted workers, which sends the same resume message. For paused workers they offer
**Resume now** and **Cancel auto-resume**. Cancelling makes the worker `interrupted` and tells the lead.

If a provider cannot continue, the lead calls `handoff_agent(worker, provider, note?)`. A writer's replacement gets a
new worktree that starts at the old worker's branch HEAD. Its uncommitted changes (tracked, staged, deleted and
untracked, but not ignored files) are carried over from a snapshot taken without touching the old worktree, and the
broker checks that the result is the identical tree before going on. If any step fails, nothing changes. The handoff is
refused while the worker's session runs a turn, and also when CloudCLI cannot confirm the session is idle (CloudCLI before
1.37.11 lacks the session-status endpoint). It is checked again just before the switch. It is also
refused when a submodule holds uncommitted, untracked or unrecorded work, which cannot be carried over. A read-only
worker is simply restarted on another provider. The new worker's first message holds the original task, the old
worker's recent activity, its last result or error, its undelivered messages and the lead's note. The old worker ends
and frees its slot, but keeps its worktree and branch, and its pending merge request is rejected. The timeline draws
an arrow from the old lane to the new one.

## Cleaning up

Merging a writer removes its git worktree but deliberately keeps its CloudCLI project, sessions, transcripts, and
branch. After the merge, its approval card and the CoAgent agent/gate drawers offer **Archive worker session** and
**Delete** when the host supports project cleanup. Archive hides the project while preserving sessions so it can be
restored from the sidebar archive view; Delete requires confirmation and permanently removes the project, sessions,
and transcripts. Finished read-only planner/reviewer workers share the lead project, so cleanup targets only their
individual session (`archiveSession` / `deleteSession`) and never the shared project or lead session.

After ending a run, the tab offers **Archive all worker sessions** (writer projects plus individual read-only sessions)
and **Delete merged branches**. Branch cleanup is
explicit and conservative: it considers only workers recorded as merged, requires their tips to be ancestors of the
lead's current `HEAD`, and uses `git branch -d`. Unmerged, ended-unmerged, missing, or still-checked-out branches are
reported as skipped and are left intact. On vanilla CloudCLI, project cleanup functions are unavailable and the UI
points to the worker project under the repository's sidebar worktree group instead.

The tab only shows branch cleanup to the lead session, but this is a UI guard rather than a security boundary: every
tab request is already authorized as the CloudCLI user. Git's ancestry check and `branch -d` are the deletion safety
boundary.

## Caveats

- Sessions started through CloudCLI's Agent API run with permissions bypassed. That covers every worker turn and
  every lead turn the broker delivers. Writers are confined only by convention to their worktree.
- The MCP server is registered user-wide, so every Claude/Codex/Antigravity session sees the coagent tools (they do nothing
  until a session submits a plan).
- The first Antigravity use in each run—either its lead or its first worker (spawn, handoff, or review)—shows this warning in the tool result and tab: “Google 条款可能将此用法视为第三方 agent 循环，存在封号风险；建议改用 API key 实例。”

See `docs/DESIGN.md` for the full design and the verified assumptions behind it.

## License

MIT for the plugin. The files in `patches/` modify CloudCLI and are AGPL-3.0 like CloudCLI itself; see `LICENSE`.
The patched CloudCLI build lives in the fork: https://github.com/hectorqin/claudecodeui (branch `coagent/v1.37.12-coagent.18`).

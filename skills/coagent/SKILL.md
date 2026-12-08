---
name: coagent
description: Start a CoAgent run using separate CloudCLI worker sessions and git worktrees, not built-in Agent/Task subagents. Use only when the user explicitly invokes this skill.
disable-model-invocation: true
---

If the `submit_plan` tool is unavailable, tell the user CoAgent works only in CloudCLI Claude, Codex or Antigravity sessions, then stop.

When invoked with a task, call `list_templates` when a saved workflow may fit, then become the lead by calling `submit_plan` with a concrete plan and optional named `template`; explicit arguments override template defaults. Template discovery is read-only and does not start a run. Follow the protocol returned by the tool. After approval, spawn the planned workers and call `wait_for_agents`: use mode `"all"` for independent work and `"any"` when later work depends on an earlier result. After plan approval you may also use read-only `delegate` for quick read-only helpers; writable work in a planned run still uses `spawn_agent`.

For a new phase, call `submit_plan` with `continue_from` and optional `carry_over`. Plain resubmits preserve explicit
budget and auto-handoff settings. Only paused workers and unmerged writers with worktrees can carry forward.

For every coder that reports, and every tester that changes production code, call `request_review`. Testers are exempt only when every changed path (both sides of a rename) is under a root `test/`, `tests/` or `__tests__/`, or is a `*.test.*` / `*.spec.*` file; anything else requires review. It handles cross-provider selection, structured findings, rework, and reviewer cleanup. Request another round after rework, then merge only after a pass. Use `skip_review` only when the user explicitly asks to bypass review, and always provide a reason.

If a worker is **paused** by a usage or rate limit, the broker resumes the same worker in its own session when the quota resets; usually just call `wait_for_agents` again. If a worker is interrupted by an error or restart, prefer `send_message` to resume the **same worker**, preserving its session context. If its provider cannot continue, call `handoff_agent` with another available provider (and any review feedback as `note`): it moves the work, including uncommitted changes, to a new worker of the same role and ends the old one.

Worker reports arrive as compact summaries. Use `get_result(worker)` only when the full details are needed. `list_agents`
hides merged and ended workers by default; pass `include_finished: true` for history. Reported read-only workers auto-end
to free their slot and are reopened automatically if you send them rework.

At the end, use `archive_run` when requested (it safely cleans merged work and stores a report), or ask the user to
archive from the CoAgent tab. `get_run_report` returns the Markdown report.

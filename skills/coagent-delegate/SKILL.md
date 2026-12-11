---
name: coagent-delegate
description: Delegate a task to another AI provider (Claude, Codex, or Antigravity) via the coagent delegate tool when the user asks another provider to inspect, review, or edit something, or starts a message with #claude, #codex, #agy, #antigravity, or #provider:model.
---

If the `delegate` tool is unavailable in this session, tell the user to restart the session to refresh the CoAgent MCP shim (CoAgent requires a CloudCLI Claude, Codex, or Antigravity session), then stop.

## When to trigger

1. **Explicit prefix (message start only):**
   - Trigger only when the message begins with `#claude`, `#codex`, `#agy` (maps to `provider: "antigravity"`), or `#antigravity`, followed immediately by whitespace or `:`.
   - `#provider:model` sets `model` to the exact identifier after `:` (do not parse `:effort` from the prefix and do not fuzzy-match model names).
   - Never trigger on `#` inside code blocks, mid-message `#123` references, or Markdown headings (`# Title`).
2. **Natural-language delegation:**
   - Trigger only when an explicit verb assigns another provider as the executor (e.g. "have/ask/let codex review ...", "hand this to agy to fix", "让/交给/请 codex 审一下", "把这个问题交给 agy 改一下").
   - Do **not** trigger on comparisons or questions about providers (e.g. "codex vs claude, which is better?", "codex 和 claude 哪个好").
   - If you are unsure whether the user wants to delegate, ask a brief clarifying question before calling `delegate`.

## Parameter mapping

- `task`: write a self-contained task (goal, relevant files, constraints, expected output); the helper cannot see this conversation.
- `role` controls read/write access: `helper`, `reviewer`, and `planner` are read-only; `coder` and `tester` are writable (isolated git worktree).
- `write: true` is shorthand **only** when `role` is omitted (equivalent to `role: "coder"`). Never pass a conflicting `role` and `write`.
- Leave `permissionMode` omitted unless the user asks for a stricter mode (omitted uses CloudCLI Agent API's default so background helpers can call `report_result` without blocking on approval prompts).
- Use `notify: "none"` for silent execution (results remain in the CoAgent tab and inbox without interrupting this chat).
- Use `wait: true` only when the user wants to wait in place; cancelling a wait does not cancel the background worker.

## Follow-ups, stopping, and result handling

- **Follow up on the same helper:** call `send_message(to: "<helper-id>", body: "...")`. Reported read-only helpers auto-end to free their slot and reopen automatically while the ad-hoc run is active; if the run already auto-ended after idling, call `delegate` again.
- **Stop receiving results or abandon a writer:** call `end_agent(worker: "<helper-id>")`. On CloudCLI hosts that support session abort (`C3`), `end_agent` quietly aborts an in-progress turn by default (pass `abort: false` to wait instead); on older hosts it stops result delivery and frees the slot once the turn finishes.
- **Relay ad-hoc results conservatively:** when a helper result arrives, briefly relay its conclusions to the user (use `get_result(worker)` only when full details are needed). Do **not** edit code or delegate further work unless the user's original request explicitly authorized it.
- **Upgrade to a formal run:** call `submit_plan` when multi-stage planning and structured review gates are needed.

## Cross-session read/send (`read_session` / `send_to_session`)

- Only use `read_session` or `send_to_session` when the user explicitly names another CloudCLI session (ID or `/session/<id>` link) outside active CoAgent runs.
- `read_session` defaults to `view: "result"` (latest assistant reply only) and wraps content as untrusted data; use `view: "messages"` with `from`/`to` only when full history is needed.
- `send_to_session` queues messages in SQLite if the target session is busy (409) and delivers them when idle. Never target the current session or an active CoAgent worker (use `send_message` for workers).
- If the target session ID does not appear in the user's latest message, CoAgent opens a confirmation gate for the user to approve before accessing that session.

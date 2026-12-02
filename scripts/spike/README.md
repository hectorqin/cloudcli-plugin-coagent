# ACP spike for Antigravity CLI (agy)

Drives `agy acp` over ACP v1 and records every JSON-RPC frame, to re-check the protocol facts in
`docs/ANTIGRAVITY.md` §3 after agy updates itself.

```bash
node scripts/spike/acp-spike.mjs [--agy ~/.local/bin/agy] [--cwd <workspace>] [--log <file.ndjson>] [--mode default|accept-edits|plan]
```

- Requires a signed-in agy (`agy`, then `/quit`). Runs one session at a time; do not run several copies at once.
- Two prompts in one session (an MCP tool call, then a file edit plus a shell command), then a fresh `agy acp`
  process resumes the session and asks about earlier context.
- `mcp-stdio-probe.mjs` is the injected stdio MCP server; it logs its env token and each call's `_meta`.
- Prints a summary (MCP calls, permission requests, errors, usage updates); the full trace is in the NDJSON log.
- It auto-approves every permission request, so point `--cwd` at a throwaway directory (the default is a fresh temp dir).

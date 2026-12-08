Task: phase 3 of the Silka. A bridge for any harness (Claude Code, Codex, Cursor, OpenCode) use the MISMO hub as manager, and for the TUI show who launched each session.

Contexto (ya hecho):
- Fases 1 y 2 en `src/silka/`: hub SSE (agent-rack, puerto 8987, token en `~/.config/agent-rack/runtime/sse-8987.json`), `withClient`, TUI, `steer`, notes and `src/silka/mcp.mjs` con `silka_notes`.
- Today Claude Code has `agent-rack` registered by stdio (a separate server per session). Therefore its subagents do NOT appear in the hub or in the TUI.
- Commands to register MCP: `codex mcp add|list|remove`, `opencode mcp ...` (see `--help`), `cursor-agent mcp ...` (on Windows, use `cursor-agent.cmd` or `agent`; see `--help`). For Claude Code: `claude mcp add|remove|get`.

Alcance: `src/silka/`, `shims/agent-shim.mjs`, `scripts/setup.mjs`, README.md y `skills/delegate/SKILL.md`. No toques node_modules.

Deliverables:
1. `silka bridge`: MCP server by stdio that makes the hub proxy.
   - If there is no live hub, it starts it apart from the process (detached) and waits for it to be ready.
   - Re-exposes the tools of the hub with the same names (`agent_run`, `codex_run` and `agent_session_create`) plus `silka_notes`.
   - When creating a session, it keeps its origin in `~/.config/silka/sessions.json` (`{sessionId: {from, depth, at}}`). `from` leaves `clientInfo.name` from the MCP initialize (e.g. claude-code or codex) or from the `SILKA_AGENT` variable.
2. Guard against appeal.
   - The shim sets `SILKA_DEPTH` (+ 1) and `SILKA_AGENT=<agente>` in the environment of each subagent.
   - The hub does not keep the environment of the calling. Therefore the bridge preplaces a `[silka depth=N from=X]` mark to the prompt, and the shim reads it, takes it from the prompt and uses it.
   - With `SILKA_DEPTH >= SILKA_MAX_DEPTH` (default 1, SEC-15), the bridge hides or rejects the tools they delegate, with a clear message.
3. `silka connect <claude|codex|cursor|opencode|all>` y `silka disconnect <...>`.
   - They register `silka bridge` as MCP server called `agent-rack` in each CLI, with their official command. Use the absolute path to Node and `src/silka/cli.mjs`.
   - If there is no official command, edit your config JSON with a `.bak` backup.
   - They are idempotent. `connect claude` replaces the current stdio record, so Claude Code shares the hub.
   - The setup calls `connect claude` by default (with `--no-bridge` to do not) and offers `--connect all`.
4. TUI:
   - Column or label "origin" in each session (you, claude-code, codex,...), with daughter sessions nested under your father when possible.
   - Fix that the live `✎` text is split in the middle of word or prayer: group the fragments up to a line jump or pause.
5. README: a section "Three modes": Claude manager, TUI and bridge between agents, with a short example of each.

Try it (you cut it):
- IMPORTANT: the 8987 Hub is alive and your session runs inside it. Don't turn it off, don't restart it or kill no processes.
- Run `connect codex`, `connect opencode` and `connect cursor` for real, and check with the `mcp list` of each CLI.
- Don't run `connect claude` (I do it when I review), but it does test your `--dry-run` version, which will print what you would do.
- With a MCP test client against `silka bridge` (clientInfo name "test"): `agent_run` of opencode responds, and the session appears in `silka ls` and TUI with "test" origin.
- `SILKA_DEPTH=2` force and verify that delegating is rejected.
- `node --check` in all and `npm run smoke` (all three agents must pass).

When you finish it responds in 10 lines or less: files, what you tested, what worked and what didn't, and what external configs you modified (with their back routes).

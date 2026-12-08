Task: Silka phase 2. Live activity of the agents, be able to redirect them, notes for the manager and a polished TUI.

Context (it is already done; do not re-re-investigate it in depth):
- Fase 1 en `src/silka/` (cli, hub, commands, format, ui con Ink). `silka hub|ls|run|send|ui` funcionan. `send` It links the message if the session is running.
- Agentes: `shims/agent-shim.mjs` traduce cursor y opencode al protocolo JSON de Claude Code (transporte `claude_stream_json` de agent-rack). Hoy cursor corre con `--output-format json`, so there's only one event at the end and the TUI no ve nada en vivo. Codex usa `codex exec --json` (JSONL) via the same shim.
- agent-rack stores the process stderr as `status` events with `metadata.stream === 'stderr'`. These events do NOT enter the final summary (`summary`), so they are a good channel of progress that does not spend tokens from the manager.

Scope: `src/silka/`, `shims/agent-shim.mjs`, README.md y package.json si hace falta. No toques `node_modules`.

Deliverables:
1. Live activity (cursor and opencode).
   - Cursor: use `--output-format stream-json` (with `--stream-partial-output` only if it helps) and process line by line.
   - OpenCode: already emits JSONL, but today it is read in block.
   - Escribe en **stderr**, immediately and in a short and legible line, each step: `→ read src/x.ts`, `→ edit src/x.ts`, `→ $ npm test`, `✎ <texto corto>`.
   - **stdout** is left only with the final line `{"type":"result",...}`, for the summary to remain short.
   - Check with a real session that those lines appear in `getSessionLogs` while running.
2. The TUI shows that activity on the right panel and makes self-scroll. For codex, it shows its events (commands, file changes, messages) equally legible, not like raw JSON.
3. Redirect: `i` key in TUI and `silka steer <id> "<instrucción>"`.
   - Cancel the session and create a new one with the same agent, model and workspace.
   - The prompt of the new one is: the original prompt + "NEW USER INSTRUCTION (has priority):..." + "Continue from the current state of the files; do not repeat what is already right."
   - agent-rack does not allow you to resume a cancelled session, so a new one is created.
   - The TUI visually links the new session to the previous one.
4. Notes for the manager. `m` key in the TUI and `silka note <id> "<texto>"`.
   - They are stored in `~/.config/silka/notes.jsonl` as `{id, sessionId, text, at, read:false}`.
   - Create a minimum MCP `src/silka/mcp.mjs` (stdio, with `@modelcontextprotocol/sdk`, which is already installed) server with the `silka_notes({sessionId?, markRead=true})` tool, which returns unread notes.
   - Add `silka mcp` to start it.
   - In `scripts/setup.mjs` register it in Claude Code as a second `silka` server (same style as agent-rack).
   - In `skills/delegate/SKILL.md` he adds a line: "When you review a session, call `silka_notes`."
5. TUI polished (most important for the user):
   - Headed with the hub (port and live or fallen) and number of sessions.
   - List with icon and color by state, agent, model, time passed and a mark if there are messages in line or notes.
   - On the right panel, under the activity, the final summary when it ends.
   - Light `n` flow: choose an agent with arrows, optional model and multi-line prompt (Ctrl + Enter or a clear key to send).
   - Confirmation before `c` (cancel).
   - Ayuda con `?`.
   - No blink and usable in a 100-column terminal.
   - Make it look professional, sober and consistent.

Try it (you cut it):
- IMPORTANT: there is already a living hub in port 8987 and your session is running inside it. Do not turn it off, do not restart it or kill process; use it for testing. Shim changes apply to each new session without restart. Cancel only the trial sessions you believe.
- `run cursor "lista los archivos de src/silka y di cuántos hay"` with `--model grok-4.7-medium-fast`: while running, `getSessionLogs` must show steps (`→ …`), and the final summary should be short.
- `steer` on an opencode running session creates the new session with the instruction.
- `note` + call `silka_notes` with a test MCP client returns the note.
- Render the TUI and check the panels and help. `node --check` in all.

When you finish it responds in 10 lines or less: which files you changed, what you tested, what worked and what didn't.

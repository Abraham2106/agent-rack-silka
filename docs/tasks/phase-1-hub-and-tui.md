Task: build Silka phase 1: a `silka` command with a shared hub and TUI (Claude Code style) to view and handle several subagent sessions.

Context (do not ever investigate it again):
- Repo Node ESM (`"type":"module"`, Node 22, Windows). Dependencia: agent-rack 0.12.1 (en node_modules, MIT). Instala dependencias nuevas con `npm install <pkg>`; `.npmrc` ya trae ignore-scripts.
- `npm run setup` genera `agent-rack.config.json` (agentes codex/opencode/cursor, puerto SSE por defecto 8987).
- El hub es agent-rack en modo SSE: `node node_modules/agent-rack/bin/agent-rack.js start -t sse -c agent-rack.config.json`. Escucha en `http://127.0.0.1:<port>/sse` and publishes his token in `~/.config/agent-rack/runtime/sse-<port>.json` (`{port, token, pid, createdAt}`).
- Existing client: `import { DashboardRemoteClient } from 'agent-rack/dist/cli/dashboard/remoteClient.js'`,. Instantiate it with `new DashboardRemoteClient(url, token)`. Methods: `connect`, `listSessions`, `getSessionStatus`, `getSessionLogs(id, cursor, limit)`, `getSessionLogTail(id, n)`, `createSession(agent, prompt, workspace, model)`, `sendInput(id, msg)`, `cancelSession(id)` y `close`.
- Known limitation: `sendInput` fails if the session is `running` (codex/cursor/opencode respond by resuming on a new shift). Therefore the TUI must ENCOLate the message and send it only when the session is no longer running.

Scope:
- New code in `src/silka/` y una entrada `bin` "silka" en package.json (plus script `"silka": "node src/silka/cli.mjs"`).
- Use Ink + React for TUI (`npm install ink react`). Use JSX only if you do not require build; if not, `React.createElement` / `htm`.
- NO modifiques `shims/agent-shim.mjs`, `scripts/setup.mjs`, `scripts/smoke.mjs` ni nada en node_modules.

Deliverables:
1. `silka hub`: starts the SSE hub with the rep config. If there is already a live one in the port (token and pid valid), it says it and comes out without error.
2. `silka ls`: list the sessions (id short, agent, status, duration, first 50 characters of the prompt).
3. `silka run <agente> "<prompt>" [--model m] [--workspace dir]`: create a background session and print your id. The default workspace is the cwd.
4. `silka send <id> "<mensaje>"`: If you are running, wait until you finish and then send.
5. `silka ui`: TUI con:
   - Left panel with list of sessions (↑ / ↓ to choose from). The state has color: running, completed, failed.
   - Right panel with the live activity of the chosen session (polling every 1-2 s, last ~ 30 lines).
   - Text box below: Enter sends the selected agent. If you are running, the message is "in line" (visible on the panel) and sent automatically at the end of the shift.
   - Teclas: `n` new session (choose agent, optional model and prompt), `c` cancelar, `q` A clear error message if there is no hub ("run: silka hub").
6. A short section "TUI (silka)" in README.md with the commands.

Try it (you cut it):
- `node src/silka/cli.mjs hub` in the background. Then `node src/silka/cli.mjs run opencode "responde solo: ok"`, then `ls` (must appear) and `send <id> "responde solo: dos"`.
- `node --check` over all new files. Leave the hub off when you finish.

When you finish it responds in 8 lines or less: files created or changed, how you tested, what worked and what didn't.

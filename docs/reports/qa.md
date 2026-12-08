# QA Silka — silka-roadmap @ 62cd500

Read-only review (code, already written log, Token ACL, status block size). The hub of port 8987 was not touched. `silka ui` was not opened: this session is not a TTY and the CLI comes out with "silka ui needs an interactive terminal." The UX was reviewed on the `ui.mjs` layout to 100 and 60 columns.

## Veredicto

At the time of this audit, Silka had the core workflow: a shared hub, a shim that did not forward the full stream to the manager, and a status block capped at 15 lines. It was not ready for unsupervised setup. Cursor wrote with `--force` and no sandbox, the bridge let a subagent control the hub and write outside `allowedWorkspaces`, and prompt text could imitate the status block. On the test machine, Cursor’s log occupied 4.2 MB in the repo, and setup granted access to the parent directories, including all of `Development` and `Personal`.

## Findings

### 1. High - Cursor ignores politics and launches `--force`

`shims/agent-shim.mjs:460-464`

At the time of the audit, the shim added `--trust` and `--force` in write mode. For `claude_stream_json`, agent-rack passed `--permission-mode acceptEdits` or `plan` (`node_modules/agent-rack/dist/adapters/claude.js:90-94`). The shim consumed that flag (`agent-shim.mjs:35`) and treated only `plan` as read-only. The audit observed automatic shell approval without sandboxing under `workspace-write`, and no worktree to contain `--force`. The log showed a `--sandbox` argument for Codex, but not for Cursor or OpenCode.

Arrangement: do not add `--force` except `security.executionPolicy === 'danger-full-access'`. In `workspace-write`, leave the CLI asking for confirmation or limit the shell to the workspace. Send the mode instead of downloading it. Book `--trust` to the directory already validated by `validateWorkspacePath`

### 2. High - The bridge exposes the entire hub and the `silka_*` tools do not look at the allowlist

`src/silka/bridge.mjs:119-124`, `src/silka/bridge.mjs:192-215`, `src/silka/bridge.mjs:244-270`

`isDelegatingTool` solo corta `*_run`, `agent_session_create` y `agent_review`. Un sub-agente sigue viendo `agent_session_send`, `agent_session_cancel`, `agent_session_logs`, `agent_session_delete` y `agent_session_list`You can read the log from another session, inject a message or cancel it. `silka_notes` viene con `markRead: true` por defecto (`notes.mjs:52-59`): the subagent eats the notes before the manager sees them.

`localTool` acepta cualquier `workspace` y `appendDecision` hace `mkdir` de `<ruta>/.silka` (`state.mjs:416-420`). agent-rack yes filters with `validateWorkspacePath`The bridge is not. The hub's token itself is well thought out: agent-rack escucha en `127.0.0.1` y exige bearer. En Windows el `chmod 0600` not applicable; `sse-8987.json` is the profile (user, Administrators, SYSTEM), not a real 0600.

Proposed fix: at `maxDepth`, expose only read access to `silka_state`, `silka_changes`, and `silka_decisions`. Reserve `silka_notes` for the manager (`from` empty or `claude`). Validate workspace paths against the configured `allowedWorkspaces` before reading or writing. Default `markRead` to `false` for non-manager callers.

### 3. High - The state can be forged and is not verifiable

`src/silka/state.mjs:279-281`

If the prompt starts with `Estado del proyecto (silka)`, `beginTurn` does not place the actual block above. Who writes the prompt (the manager, or an agent who delegates) replaces branch, HEADThe block is also not delimited as data: the summaries of other agents go into crude (`formatBlock`, lines 243-249, 48 characters). `[silka depth=… from=…]` is rewritten on the bridge (`bridge.mjs:139-141`), so there is no depth. `from` does not heal beyond removal `[]` (`bridge.mjs:131-136`); a line jump fits the mark and `origin.mjs:19-22` it is kept if the name does not contain `claude|codex|cursor|opencode`.

Fix: always put the block before, after removing a false header. Wrap it in a fixed delimiter and say in a line that is data, not instruction. Pass `from` through `originLabel` and reject controls (`\r`, `\n`).

### 4. High - What returns to the manager has no end; the failure hits the stream

`shims/agent-shim.mjs:410-420`, `shims/agent-shim.mjs:423-429`

El camino feliz de Cursor/OpenCode sends a single line `type:result` And the steps are going to stderr. That's okay and it avoids the `### Tool Calls Executed` de agent-rack. Nadie recorta `result`. In the log of Cursor today the result measures 1711 characters. If there is no `result`, the last 2000 characters of the stdout (the stream-json, with file content) are sent and, if there is error, another 1500 of stderr. OpenCode returns the last `part.text` or all the concatenated errors, without limit. The skill asks ≤ 5 lines; the code does not require it.

The block to the worker does fit in 15 lines (`state.mjs:252`). Today, in this repo, are 4 lines and 85 characters. In a real prompt saved in `shims/logs/last-codex.log` the top was filled and a line was meting routes of `graphify-out/cache/.../<hash>.json`. `taskFiles` ya excluye ese prefijo (`state.mjs:218-221`); `fileList` (`state.mjs:210-216`) continues not to cut the route, and the lines `otros:` se repiten. OpenCode declared 7719 tokens input in a answer of a word: the majority is the model system, no SilkaBut the block doesn't help when a line is hundreds of characters.

Arrangement: cut the `result` to about 8 lines or ~ 600 characters before `emit`, and do not attach raw stdout. In the failure, a `exit` + line the last `✗`. In `fileList` and `oneLine(ruta, 40)` do not repeat the same agent + file couple.

### 5. High - Logs keep the entire stream within the allowed workspace

`shims/agent-shim.mjs:556-563`

`writeLog` turns stdout and stderr integers. `shims/logs/last-cursor.log` weighs 4 275 818 bytes: 7131 `thinking` events, 398 `tool_call` and the contents of the files that the agent read. It is in `.gitignore`, but the directory lives within the repo and the default of `allowedWorkspaces` includes that repo. The following Cursor with `--force` can read it. The prompt is cut to 8000 characters; no stream is available.

`last-codex.log` also sends the stderr of Codex al proceso (`agent-shim.mjs:536-539`). There appear errors of MCP ajenos (OAuth of other servers, without the bearer). agent-rack mete ese stderr en el summary (`describeEmptyResult`).

Arrangement: loguar only header, exit and `→` / `✎` lines already cut, or disable the log except `SILKA_DEBUG=1`. Write it on `%LOCALAPPDATA%\silka\logs`, outside the workspace. Do not forward the Codex raw stderr; pass it through `clipStep`

### 6. High - Racing when writing the shared state

`src/silka/notes.mjs:52-59`, `src/silka/origin.mjs:25-37`, `src/silka/hub.mjs:98-109`, `src/silka/state.mjs:33-56`, `src/silka/commands.mjs:87-94`

- `unreadNotes` reads the entire file and rewrites it. `appendNote` does `appendFile`. If a note comes in between, `writeNotes` erases it.
- `rememberOrigin` and `rememberSession` are leer- modify-write without lock. Two high ones at the same time lose an origin and the TUI stops nesting.
- `withLock` Wait 4 s and then run the same, without the lock (`state.mjs:55`). At 8 s another process erases the lock by mtime (`state.mjs:50`) even if the owner is still inside. `refreshConflicts` llama a `captureFiles` con el lock tomado (`state.mjs:336-338`); un `git status` slow in a dirty tree shoots both.
- `waitUntilSettled` comes out at 20 s even though the session follows `running`, and `redirectSession` creates another. There are two agents left over the same files. Timeout is not a mistake.

`attachTurn` is swallowed any failure (`agent-shim.mjs:75-77`) and the agent runs without state and without notice.

Arrangement: one log per file of `~/.config/silka` and by `silka-prompts.json`, the same pattern `wx` but without the `return fn()` of the timeout: if there is no lock, fail the turn. Do not steal the lock; write a pid and a timestamp that the owner renews. In `steer` if at 20 s it is still busy, return error and do not create the new session. If `beginTurn` fails, fail the shim.

### 7. High - In Windows, Ctrl + C and the shim do not kill the tree

`src/silka/hub.mjs:171-173`, `shims/agent-shim.mjs:541`, `shims/agent-shim.mjs:613`

agent-rack cancela con `taskkill /T` (`node_modules/agent-rack/dist/engine/process.js:10-16`). `silka hub` no: `child.kill()` on the United Nations agent-rack. En Windows eso no baja a los nietos (Codex, `cursor-agent` The shim does the same with his son and does not listen. `SIGBREAK`. `ensureHub` (`hub.mjs:137-143`) hace `spawn` detached y `unref`If two customers start at once and the token does not yet exist, there are two processes left fighting the port. `error` handler: a failed spawn is expected 20 s and abandoned.

Arrangement: copy `signalProcessTree` (taskkill `/T` and `/F` at 2 s). In `ensureHub`, a port lock before spawn and kill the child if the token does not appear.

### 8. Media - The Sim uses Cursor Node to launch CLI

`shims/agent-shim.mjs:147-148`

A `.js` binary is run with `process.execPath`. `shims/logs/last-codex.log` shows `C:\Users\<usuario>\AppData\Local\cursor-agent\versions\2026.11.19-f005e9d\node.EXE`, `connect.mjs:16-26` already avoids that Node when registering the MCP (`stableNode`), because that route disappears when Cursor is updated. The hub that was left alive continues to use it in each shift.

Fix: `launcher` use `stableNode()` when the executable is a `.js`.

### 9. Media - The setup default opens the parent directory

`scripts/setup.mjs:111-113`

Si no hay `--workspace` ni config previa, `allowedWorkspaces` es `path.dirname(ROOT)`The config of this machine has `C:/Users/<usuario>/<carpeta-1>` y `C:/Users/<usuario>/<carpeta-2>`Any accepted agent can work on all these projects, not just on the repo. The routes with space (`Agent Rack`) van bien en el `spawn` por argv. `connect.mjs:36-47` cites the argument if there are spaces, but with `shell: true` en Windows un `&` o un `%` On the road, he doesn't escape.

Arrangement: the default is the repo, not the father. Documenting that expanding is an explicit flag. `quote`, escapar `%`, `&`, `^` y `"` cuando `shell` es true, o dejar `shell: false`.

### 10. Mean - Rare routes in diff and processes that the timeout does not collect

`src/silka/state.mjs:144-156`

`git status --porcelain=v1` does not use `-z`. A quotation route or ` -> ` is part of `slice` and a quotation replace; a Git (`\343\200`) escape is literal and the conflict points to the wrong file. A loose space does survive.

The agent-rack timeout kills the shim tree. The bridge (`bridge.mjs:151-155`, 3600 s) only cuts the MCP call; it does not add another death. Right if agent-rack meets. If the shim ignores `SIGTERM` the shift is orphaned until `taskkill` agent-rack which the shim handler does not replicate.

Arrangement: `git status --porcelain=v1 -z` and start by `\0`. In the shim, the same `taskkill /T` from found 7.

### 11. Media - UX of TUI: Enter to another session

`src/silka/ui.mjs:381-388`, `src/silka/ui.mjs:44`, `src/silka/ui.mjs:248`, `src/silka/ui.mjs:448-493`

Five changes, with greater impact:

1. With text in the composer, ↑ / ↓ change the session and Enter sends that text to the new session. The draft is global. I fix: if `draft` is not empty, the arrows move the cursor of the text; Enter sends to the session that was selected at the start of writing.
2. At 100 columns the left panel is left in ~ 34 useful characters (`leftWidth` 38). `▶`, id, agent, `QN!` and origin and time are not fit, and the origin is cut right away. Fix: row 1 = icon + id + agent + marks; row 2 = origin + time + prompt.
3. If the terminal is less than 60 columns, the layout is forced to 60 (`ui.mjs:44`) and the `truncate` is overrun. I fix: use the real width and, below 80, stack list and vertical activity.
4. `n` creates the session in `process.cwd()` (`ui.mjs:248`), not in the chosen session workspace, and the wizard does not ask folder. A `allowedWorkspaces` rejection fits in a banner of a line. I fix: a folder step with the current session workspace as default, and the complete error on the panel, not just on the banner.
5. `c` confirma con `s` o `y`; the rest of the IU is in Spanish. Help (`?`) cover the list, so `Q`, `N` y `!` are explained out of context. There is no shortcut to empty the tail. `s` (yes) and `n` (no), dejar la leyenda `Q` `N` `!` in the foot, and `x` to drop the tail of the chosen session.

Empty states and colors, in the rest, are understood: "Without sessions, n creates a.", "red hub" ● fallen, "icons besides color. The shortcut foot matches the code.

### 12. Media - Duplication, large files and `agent-rack/dist`

Private imports, which a `agent-rack@0.12.1` boom can break:

- `src/silka/hub.mjs:5-7` — `dist/cli/dashboard/remoteClient.js`, `dist/config/schema.js`, `dist/security/auth.js`
- `src/silka/bridge.mjs:6` — `dist/security/auth.js`

`ui.mjs` measures 689 lines and mix network, conflict, assistant and layout. `agent-shim.mjs` 645 and mix three CLI, state and log. There are two `originLabel` distintos (`origin.mjs:19` shorten the name; `format.mjs:184` lee `.from`). Hay dos `oneLine` (`state.mjs:104` y `format.mjs:49`), dos parsers de la marca `[silka …]` and two tool verbs maps (`agent-shim.mjs:213` y `format.mjs:64`). `scripts/setup.mjs:196-205` also records `src/silka/mcp.mjs`, que solo expone `silka_notes`Two servers can mark the same notes as read.

Arrangement: a `src/silka/rack.mjs` module that focuses on these three imports and fails with a message if the form does not match. Start `ui.mjs` on `ui-list.mjs`, `ui-wizard.mjs` and `ui-estado.mjs`. Unify `originLabel` to `oneLine` with the mark. Stop recording the MCP released from notes when the bridge is active.

### 13. Medium: no automated tests

`package.json` has no `test` script. What can be covered today with `node:test` without launching a CLI or the hub:

- `readSilkaMark` / `stampPrompt`: a single brand, depth that does not rise, `from` with line jump.
- `formatBlock`: maximum 15 lines, cut routes, without `graphify-out/`, the prompt cannot supplant the header.
- `finishCursor` and `finishOpencode`: cut result; without `result` the stream is not glued.
- `cursorSpec`: `plan` mode does not appear `--force`; document the `acceptEdits` case when finding 1 is closed.
- `withLock` + `beginTurn` / `finishTurn` in two processes over a dir temp: no task is lost.
- `appendNote` concurrent with `unreadNotes`: the new note is still in the file.
- `nestSessions`: ciclo de `parentSessionId` y `steeredFrom`.
- `parseArgs` and `quote`: `Agent Rack` route and a `&`.
- `isDelegatingTool` / `depthBlockMessage`: to depth 2 there is no `agent_session_send` left if the find 2 is closed; until then, a test that sets the white list.

### 14. Media - Someone new cannot install, use and uninstall alone

Falta, en este orden:

- The README does not say that you have to leave `silka hub` (or the bridge, which starts it) running, or how to know the port. The first useful error is "run: silka hub," but the setup does not start the hub or create direct access.
- There is no `silka doctor` (Node, the three CLI, login, config, hub vivo, workplaces).
- At the time of the audit, there was no `silka uninstall` or `silka gc`. `disconnect` removed the MCP registration without deleting `~/.claude/skills/delegate`, `~/.config/silka/`, `silka-prompts.json`, or repository-local `.silka/` directories. `sessions.json`, `notes.jsonl`, `tasks.json`, and `decisions.jsonl` were unbounded. Agent Rack pruned session data after 120 minutes (`sessionRetentionMinutes`); Silka did not.
- The TUI does not choose workspace (finding 11) and the wizard does not show the default model that is already in the config.
- `mcp.mjs` and the bridge are recorded both (find 12). Who reads the README does not know which one `silka_notes` responds.

Arreglo: `silka gc` that erases origins and session prompts either outside the hub, read notes of more than 7 days and tasks `.silka` over 14 days. `silka uninstall` que haga `disconnect all`, delete the skill and, with `--purge`, `~/.config/silka`A paragraph of README: hub, TUI, bridge, and "the default is this repo."

### 15. Low - Missing errors and wide trash

`src/silka/ui.mjs:136` ignora el fallo de `refreshConflicts`. `agent-shim.mjs:594` ignores a line that is not JSON. `bridge.mjs:257` sigue si `agent_session_list` fails and then the depth remains in the environment variable, that Cursor y OpenCode do not send back: the daughter session is born in depth 0 (`bridge.mjs:105`). El pie del TUI and the aid does not fit in 80 columns and are cut with `clip`.

Arrangement: a banner "state not available" when the refresh fails. If the hub could not be listed, do not delegate. Show short shortcut on the foot and length only on `?`.

## Eight priority fixes

1. Find 1 - remove `--force` except `danger-full-access` policy.
2. Find 2 - white list of bridge and `allowedWorkspaces` tools in `silka_*`.
3. Find 3 - the state block is always written by Silka, never the prompt.
4. Find 6 - real locks in notes, origins, prompts and `.silka`; `steer` does not open another session if the previous one is still alive.
5. Finding 4 - hard top of the text that returns to the manager, without hitting the stream.
6. Find 5 - stop writing the stream-json on `shims/logs/` inside the repo.
7. Find 7 - `taskkill /T` when turning off the hub and killing the shim.
8. Find 11.1 - arrows do not change session while there is a draft.

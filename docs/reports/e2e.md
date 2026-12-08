# E2E Silka

Tested commit: `62cd500` (`silka-roadmap`). The test left the hub at `127.0.0.1:8987`, the Codex, Cursor, OpenCode, and Claude configuration, and other sessions untouched.

## Summary

**27/29 pasan.**

Two cases fail: installation from scratch and invalid model error. There is a third defect, low severity, seen during the shared state (a file written outside the agent was left in his name).

## Tabla

| # | Caso | Command | Expected | Real | |
|---|---|---|---|---|---|
| 1 | Installation from scratch | `git clone` del repo a `%LOCALAPPDATA%\Temp\silka-e2e\clone` y `npm run setup -- --no-register --no-skill --workspace <tmp>` | Config valid and help ready to run | `ERR_MODULE_NOT_FOUND: Cannot find package 'agent-rack'` before `npm install`. Exit 1 | FAIL |
| 2 | `silka --help` | In the clone, after `npm install` by hand and repeat the setup | Texto de ayuda, exit 0 | Full help. The set already with `node_modules` wrote the config, validated and left the record in dry-run | PASS |
| 3 | `ls` | `npm run silka -- ls` | Hub session table | Table with id, agent, status, time, origin and prompt | PASS |
| 4 | `run` opencode | `run opencode "Crea e2e-cli-opencode.txt … pong" --workspace sandbox` | Session and file | `6e300594` completed `LISTO`. File: `pong` | PASS |
| 5 | `run` cursor | `run cursor … --model grok-4.7-medium-fast --workspace sandbox` | Session with that model and file | `a86a6908`. Meta `model=grok-4.7-medium-fast`. File: `cursor` | PASS |
| 6 | `run` codex | `run codex "Crea e2e-cli-codex.txt …" --workspace sandbox` | Session and file | `5e998231` completed `LISTO`. File: `codex` | PASS |
| 7 | Queued `send` | `send 6e300594 "… dos"` while the first shift followed | Tail and shipping notice when finished | `en cola: esperando a que termine el turno…` and then `enviado 6e300594`. The file was left `pong` + `dos` | PASS |
| 8 | Immediate `send` | `send 6e300594 "Responde solo: tres…"` with the session already `completed` | Tail-free shipping | `enviado 6e300594` without the line of tail. Final summary: `tres` | PASS |
| 9 | `steer` | `steer 6e300594 "Responde solo: redirigido…"` | New session, same agent, instruction with priority | `197020df`, `steeredFrom=6e300594`, model `opencode/hy4-flash-free`, summary `redirigido` | PASS |
| 10 | `note` | `note 6e300594 "nota e2e cli revisa el diff"` | Id de nota | `da9b9920-bf00-4965-91a3-f4427d0c226c` | PASS |
| 11 | No hub | In the clone, `port` 18987 (no one listens) and `silka ls` | Error asking to lift the hub | `No hay hub. corre: silka hub`. Exit 1. The 8987 hub was not touched | PASS |
| 12 | Unknown agent | `run nope "hola"` | Error with the real list | `Agente 'nope' no está en la config. Disponibles: codex, opencode, cursor`. Exit 1 | PASS |
| 13 | Unknown ID | `note` / `send` / `steer` with `deadbeef000` | Session error | All three: `No hay sesión 'deadbeef000'.` Exit 1 | PASS |
| 14 | Invalid model | `run opencode "responde solo ok" --model modelo-que-no-existe-e2e --workspace sandbox` | Error to name the model | Exit 0 and `a5aaaf32` session. At 2 s `completed` was left with `error` summary. The log only has `✗ error` | FAIL |
| 15 | Workspace no permitido | `run opencode … --workspace %LOCALAPPDATA%\Temp\silka-e2e\denied` | Rechazo | `not within allowedWorkspaces` (Development y Personal). Exit 1 | PASS |
| 16 | Bridge `listTools` | MCP client connected to `node src/silka/cli.mjs bridge` | Hub tools plus Silka tools | Includes `opencode_run`, `silka_notes`, `silka_state`, `silka_changes`, `silka_decide`, `silka_decisions` | PASS |
| 17 | `opencode_run` | Same client, with a prompt that creates `e2e-bridge-opencode.txt` | Short text and file | `isError=false`, text `LISTO`. File: `bridge` | PASS |
| 18 | `silka_notes` | `markRead: false` | Unread notes, including case 10 | JSON with `da9b9920` and conflict notes | PASS |
| 19 | `silka_state` | `workspace=sandbox` | Block up to 15 lines | `master @ fb1675a` Rama, `otros:` lines, decision and graph | PASS |
| 20 | `silka_decide` | texto `e2e: decision de prueba del bridge` | Line with date and author | `2026-11-20T22:38:32.712Z e2e-bridge: e2e: decision de prueba del bridge` | PASS |
| 21 | `silka_changes` | without `since` | Changes in the last 2 hours | List with files and summaries, including `e2e-cli-opencode.txt` | PASS |
| 22 | `SILKA_DEPTH=2` | Separate bridge with this environment variable | Do not list delegation tools and reject `opencode_run` | `listTools` excludes `*_run` and `agent_session_create`. The call returned `No se puede delegar: SILKA_DEPTH=2 ya alcanzó el máximo (2)` | PASS |
| 23 | Project status across consecutive sessions | OpenCode writes `e2e-seq-a.txt` (`SEQ_A_77`); the next session should see it | The prompt of the second takes the change | `e2e-seq-b.txt` = `otros: opencode e2e-bridge-opencode.txt, e2e-seq-a.txt — LISTO`. `last-opencode.log` prepends `Estado del proyecto (silka)` | PASS |
| 24 | State, two at a time | Two OpenCode sessions touching `e2e-conflict.txt` (`775ec584`, `084f5b58`) | Conflict and note | The two tasks leave the file in `ambiguous`. `conflicts` notes `e2e-conflict.txt` in both sessions. Note: `Conflicto: opencode 4cd6bb77 y opencode f224e0e7 tocan e2e-conflict.txt a la vez.` The TUI showed `N!` on both rows | PASS |
| 25 | `graph status` | `silka graph status sandbox` | Graphify and graph status | `Graphify: graphify 0.9.114` y `sandbox\graphify-out\graph.json` | PASS |
| 26 | `graph build` | `silka graph build sandbox` | AST y `graph.json` | `3 nodes, 3 edges`. The final status repeats `query_graph, get_node, get_neighbors` tools | PASS |
| 27 | Codex delega a opencode | `run codex` asking only `opencode_run` (MCP `agent-rack` already pointed to the bridge; config was not rewritten) | `parentSessionId`, depth 1, resumen corto | Padre `b424c157` resumen `child-ok`. Hija `7cb4352c` opencode, origen `codex`, `depth: 1`, `parentSessionId` del padre, resumen `hola` | PASS |
| 28 | TUI | `silka ui` en ConPTY de 120×40 | List, live panel, help and keys | Se vio el encabezado `hub :8987 ● vivo`, the list, the panel (`→ $ powershell…`, `→ write e2e-conflict.txt`, `✎ LISTO`, `resumen`) y el anidado `↳ 197020df` bajo `6e300594`. Keyboard testing was inconclusive; see below | PASS |
| 29 | `npm run smoke` | `npm run smoke` | All three agents create `sandbox/smoke-<agente>.txt` | codex 21 s, opencode 8 s, cursor 16 s. All three returned `isError=false`, replied with `LISTO`, and wrote `hola "mundo" & 100%`. Exit 0. The SSE sidecar reported `EADDRINUSE` on port 8987 and fell back to stdio | PASS |

## TUI: what was not proven

The good frame came out when the PTY closed; ConPTY did not deliver intermediate frames, so the keys could not be stated:

- `?` (ayuda), `e` (estado), `n` (session assistant), `i` (redirigir), `m` (nota guardada), `c` with confirmation and `q`.
- An early attempt put the text in the composer (`› mnota-tui-e2e innq`) instead of opening modes.
- Several in a row came out at the moment, with 83 bytes and undrawn.

The row, the live panel, `N`, `!` And the nesting did read in a full frame.

## Fallas

### 1. Alta — `npm run setup` no instala un clon limpio

The documented command dies when you load the script, before you reach the `npm install`.

Reproducir:

```bash
git clone <este repo> /tmp/silka
cd /tmp/silka
npm run setup -- --no-register --no-skill --workspace /tmp/silka-ws
```

Result: `Cannot find package 'agent-rack' imported from …/src/silka/hub.mjs`.

Suspect: `scripts/setup.mjs` imports `connect.mjs` into the module load. `connect.mjs` imported `repoRoot` from `hub.mjs`, and `hub.mjs` importing `agent-rack` in the first line. That chain runs before the block that `npm install` makes when `node_modules/agent-rack` is missing. With the units already installed, the same setup ends well.

### 2. Average - invalid model ends in the word `error`

`silka run` returns the id and comes out 0 (the turn is in the background). `a5aaaf32` session ended in 2 s with `summary: "error"`, `is_error: true` and a single `✗ error` event. It does not say that `modelo-que-no-existe-e2e` does not exist.

Reproducir:

```bash
npm run silka -- run opencode "responde solo ok" --model modelo-que-no-existe-e2e --workspace sandbox
```

Suspect: `onOpencodeEvent` in `shims/agent-shim.mjs`. `type === 'error'` uses `ev.error.data.message`, then `ev.error.name` and if there is no `'error'` literal, `finishOpencode` publishes that chain as a result.

### 3. Low - a foreign file is left as agent change

The codex task `b5a649ce` (`5e998231` session, 22: 38: 14-22: 38-41) recorded `files: ["e2e-bridge.mjs", "e2e-cli-codex.txt"]`. The agent was only supposed to create `e2e-cli-codex.txt` and `e2e-bridge.mjs` was written by the test harness in `sandbox/` during that window. `silka_changes` showed it as a codex change.

Play: launch a shift with workspace `sandbox` and, before you finish, create another file visible to `git status` in that workspace.

Suspects: `captureFiles` / `changedPaths` (`attributeChanges`) in `src/silka/state.mjs`. The diff is the whole `git status` of the workspace between the start and end of the shift, not only what the agent process wrote.

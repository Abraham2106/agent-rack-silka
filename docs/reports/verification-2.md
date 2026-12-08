# Round 2 verification

Commit: `824ffc2` (`silka-roadmap`, QA round 2: Cursor workspace-write on Windows). Hub `127.0.0.1:8987` It didn't touch. `~/.codex`, `~/.config/opencode` ni la config de Claude. `connect all --dry-run` did not rewrite `~\.cursor\mcp.json` (sigue en 21:43Z; el directorio `.cursor` changed time because the current agent writes there.) The process tests go in `%TEMP%\silka-v2` y `sandbox/`.

## Summary

**11/13 1 failure (item 4) 1 without proof (item 12).**

`npm test`: 11/11 in 2.6 s. `node --check` on repository `.mjs` and `.js` files outside `node_modules` and `sandbox`: `NODE_CHECK_OK`. `npm run smoke`: exit 0 (codex 44 s, opencode 12 s, cursor 23 s, all three returned `isError=false`; output file `hola "mundo" & 100%`). The sidecar reported `EADDRINUSE` on port 8987 and fell back to stdio.

In Windows with `workspace-write`, Cursor carries `--force`. `--permission-mode plan` has `--mode plan` and `--force` does not carry.

## Tabla

| Item | Outcome | Evidence |
|---|---|---|
| 1. Cursor: `--force` only where it plays, and `plan` → `--mode plan` | PASS | Hub meeting `563545a1` (modelo `grok-4.7-medium-fast`, political `workspace-write`). `last-cursor.log.1`: `… --trust --model grok-4.7-medium-fast --force`. Resumen `OK-CURSOR`. Shim directo `--permission-mode plan`, exit 0: `last-cursor.log` line `cmd=… --trust --model grok-4.7-medium-fast --mode plan`. No aparece `--force`. The README (lines 200-202) describes the three cases, including Windows. |
| 2. White list of bridge and `allowedWorkspaces` | PASS | An MCP client connected to `node src/silka/cli.mjs bridge` with `SILKA_DEPTH=0` and client name `claude`. `listTools` included `opencode_run`, `silka_notes`, `silka_state`, `silka_changes`, `silka_decide`, and `silka_decisions`. `silka_state` and `opencode_run` returned `isError=true` for `C:/Windows` and paths containing `..`. At `SILKA_DEPTH=2`, the `opencode` client saw only `silka_changes`, `silka_decisions`, and `silka_state`; `opencode_run` and `agent_session_send` were rejected. An `opencode` client at depth 0 did not see `silka_notes`. |
| 3. Non-supportable status and mark | PASS | Sim with fake `OPENCODE_BIN` and prompt that starts with `Estado del proyecto (silka)` plus `[silka depth=0 from=x]`. The log preplaces the real block and leaves the fake as `Estado del proyecto (texto)`, the mark remains on the body. The task is `from: "tú"` (not `x`). `sk-FAKE1234567890TOKEN` comes out as `[redactado]`; the Hub `188c318f` session sums up: `El bloque «Estado del proyecto (text…` [saw the header escaped]. |
| 4. The session ends even if a son leaves the stdout open, and that son dies. | FAIL | The Hub Session `f1c50ced` (opencode, `start /b` + `node -e setInterval`) went on to `completed` en ~30 s (`00:03:43Z`–`00:04:13Z`, resumen `LISTO`): did not stay `running`The son didn't die. `sandbox/v2-child.pid` = `18360`, `node -e setInterval`, padre `26236` I killed him when he was registered. The case of the agent's still hung tree does die: shim + false opencode, inherited stdout, `SHIM_EXIT 0` In 1693 ms and the son's pid no longer exists. `start /b` leaves the tree and `taskkill /T` no lo alcanza. |
| 5. `npm run setup` in a clean clone | PASS | `git clone` a `%TEMP%\silka-v2\clone` (without `node_modules`). `npm run setup -- --no-register --no-skill --workspace %TEMP%\silka-v2\ws`: `Instalando dependencias`, `added 165 packages`, `Config válida`, exit 0. Non-blocking warning: `DEP0190`. Second pass, already with the created folder, also exit 0 and `Config válida`. |
| 6. Concurrent writing and `steer` if the session is still alive | PASS | `npm test`: `dos procesos no se pisan las notas` (1.3 s). `steer` over `dbc6964a`, `status=running`. The hub was left by `cancelled` to `00:08:34.376Z` and opened `7f1005ef` on `00:08:34.419Z`; there were no two `running` sessions at the same time. The message of the 20 s was not seen: the cancel did so recorded. |
| 7. Manager response size limit | PASS | The fake shim emitted 4000 `A` characters and a `tool_use` event for `contenido-secreto-del-archivo.ts`. Its standard output contained one JSON result (`type=result`) with a 2000-character `result` ending in `…(recortado; ver silka logs)`. `hasSecret=false`, `hasTool=false`. Stderr: `→ read contenido-secreto-del-archivo.ts` y `✎ AAAAA`. |
| 8. Rotating logs in `~/.config/silka/logs/` without tokens | PASS | The new log is in `~\.config\silka\logs\last-opencode.log` (and `.1` after rotation). `shims/logs/` was not rewritten (`last-opencode.log` remained at 4:46 PM, `last-cursor.log` in 5: 36 PM). `token=sekreto-v2` y `sk-FAKE…` do not appear; yes `[redactado]`. |
| 9. `taskkill /T` when turning off the hub and killing the shim | PASS | The hub on port 8987 stayed running. The hub and shim's `signalProcessTree` helper was tested on a three-process tree. PIDs `3056` and `41720` were initially alive; after `/T` and `/F`, all three processes were gone within 2 seconds. In case 4, the shim also stopped the child that remained in its tree. |
| 10. Invalid model with a clear message | PASS | `f2c39ec8` opencode, about 5 s, summary `modelo 'modelo-que-no-existe-e2e' no existe para opencode` (a specific message rather than just `error`). `932e0f9a` codex: the same message prefixed by `Error:`. `b0576e09` cursor: `Cannot use this model: modelo-que-no-existe-e2e. Available models: …`. |
| 11. Attribution: do not hang other files; if there is another task, "ambiguous" | PASS | Tasks in `sandbox/.silka/tasks.json` overlapping (`563545a1`, `f1c50ced` and `3db7391c`): `files: []` or `ambiguous: ["v2-child.pid"]`. The pid was created by the other agent. The files that were already dirty at the start of the shift did not enter. |
| 12. Flechas del TUI con borrador | NOT TESTED | `silka ui` in ConPTY and WinPTY (120 × 40). Node ve `TTY=true`, but the IU did not paint: 16 bytes (`\x1b[?9001h\x1b[?1004h`) and, when closed, 8 bytes without the word `silka`. There was no selected row to press arrows on. The processes of that test were closed. |
| 13. No file task says no change. | PASS | In the real prompt of `563545a1` y en `last-cursor.log` del modo plan: `otros: opencode sin cambios — No voy a seguir…` y `otros: cursor sin cambios — NO-DEBIO`. `silka_state` bridge also brings `otros: opencode sin cambios — modelo 'modelo-que-no-existe-e2e'…`. |

## Regresiones

The 29 cases of `docs/reports/e2e.md`, repeated on `824ffc2`:

| Caso | Outcome | Evidence |
|---|---|---|
| 1. Setup limpio | PASS | Item 5. `added 165 packages`, item 0. |
| 2. `silka --help` en el clon | PASS | `HELP_EXIT 0`. |
| 3. `ls` | PASS | Table from the hub on port 8987, exit 0. |
| 4. `run` opencode | PASS | `188c318f` y `f1c50ced` completaron. |
| 5. `run` cursor | PASS | `563545a1`, modelo `grok-4.7-medium-fast`, resumen `OK-CURSOR`. |
| 6. `run` codex | PASS | Smoke: codex 44 s, `LISTO`, correct output file. |
| 7. `send` en cola | NO REPETIDO | There wasn't a shift left in progress for me to stick to. |
| 8. `send` directo | PASS | `enviado 188c318f`, no `en cola` line. Exit 0. |
| 9. `steer` | PASS | `00d885c4` → `3db7391c`; `dbc6964a` → `7f1005ef`. |
| 10. `note` | PASS | `5278281b-6edb-43ba-aef4-faf9a37b08fb`. |
| 11. Sin hub | PASS | Clone with `port` set to 18987: `No hay hub. corre: silka hub`. Exit 1. |
| 12. Agente inexistente | PASS | `Agente 'nope' no está en la config…`. Exit 1. |
| 13. Unknown ID | PASS | `note` / `send` / `steer` `deadbeef000`: `No hay sesión 'deadbeef000'.` |
| 14. Invalid model | PASS | Item 10. |
| 15. Workspace no permitido | PASS | `C:\Windows`: `not within allowedWorkspaces`. Exit 1. |
| 16-22. Bridge, notes, status, decision, changes, depth 2 | PASS | Item 2. `silka_notes` with `markRead: false`. Decision `2026-11-21T00:02:08.013Z claude: v2: decision de verificacion` |
| 23. Project status across consecutive sessions | PASS | `563545a1`'s prompt already cites the `188c318f` summary. |
| 24. Two concurrent sessions | PASS | `v2-child.pid` It was `ambiguous` in the overlapping tasks. |
| 25. `graph status` | PASS | `Graphify: graphify 0.9.114` y `sandbox\graphify-out\graph.json`. |
| 26. `graph build` | PASS | `60 nodes, 75 edges`. Exit 0. (The `sandbox/` tree is larger than in the E2E.) |
| 27. Codex delega a opencode | NO REPETIDO | |
| 28. TUI | NO REPETIDO | Item 12, the frame didn't come out. |
| 29. `npm run smoke` | PASS | Exit 0. Cursor responded 61 characters (`Creo smoke-cursor.txt…LISTO`); the file is the text requested. |

There is no other product failure in repeated cases. The new is in the pending.

## Pending

1. **Alta.** Item 4. Windows, `start /b` deja un `node` I live after the session is over `completed`. `f1c50ced` finished; the pid `18360` I was still, with the father already dead, so `taskkill /T` A son who is still on the agent's tree does die.
2. **Media, nuevo.** Cancel does not close the task of `.silka`. El hub tiene `00d885c4` y `dbc6964a` en `cancelled`, pero `sandbox/.silka/tasks.json` las sigue en `status: "running"` (arranques `00:03:48Z` y `00:08:30Z`, `finishedAt` null). As long as they continue like this, a new file in that workspace is marked ambiguous.
3. **Baja.** Codex, invalid model: the useful summary is preceded by `Error:` (`932e0f9a`). OpenCode no.
4. **Baja.** `silka_notes` from a client who is not the manager responds `SILKA_DEPTH=0 ya alcanzó el máximo (2)`, not that the tool is only the manager. Under the top, that client continues to see `agent_session_send`.

# Round 1 verification

Commit: `7144472` (`silka-roadmap`, including `eb54790`). The hub at `127.0.0.1:8987` and the Codex, Cursor, OpenCode, and Claude configuration were left untouched. The test did not run `connect`.

## Summary

**5/13 with evidence of a real run of the code already corrected. 0 confirmed failures. 8 items without proof.**

The Cursor session under `workspace-write` could not launch commands other than `ls`, which exited with code 0. `node --version`, `npm test`, `git`, and a subagent request returned `Rejected:` immediately, even when approval was requested. `~/.cursor/cli-config.json` allowed only `Shell(ls)`. The new shim log did not include `--force`, so the CLI no longer approved shell commands automatically.

The evidence of the 5 items that pass is from the immediately earlier run on the same tree (setup 23: 31Z, invalid model 23: 34Z, smoke 23: 34-23: 36Z), plus the log that that that run left in `~/.config/silka/logs/`. This session could not repeat it.

`npm test`, `node --check` and an own `npm run smoke` did not run. The 23: 34Z smoke did end at 0 (see regressions).

I did not start hubs, TUIs or servers. I was unable to close the `node sandbox/e2e-tui-phases.mjs` that was already in operation since 22: 47Z (pid 29352 in the terminal of that test): a different command of `ls` is needed.

## Tabla

| Item | Outcome | Evidence |
|---|---|---|
| 1. Cursor without `--force` unless `danger-full-access` | PASS | `~/.config/silka/logs/last-cursor.log` (5:36 PM), cwd `sandbox`, config policy `workspace-write`. Command line: `cursor-agent … -p --output-format stream-json --stream-partial-output --trust <prompt>`. `--force` does not appear. README (lines 200-202) documents `read-only`, `workspace-write` y `danger-full-access`- It did not take a turn. `--permission-mode plan`. |
| 2. White list of bridge and `allowedWorkspaces` | NOT TESTED | A MCP client is needed. The shell does not run `node`. |
| 3. Non-supportable status and mark | NOT TESTED | No fake header or `[silka depth=0 from=x]` prompt was sent. |
| 4. The session ends even if a son leaves the stdout open, and that son dies. | NOT TESTED | No opencode or `ping` / `setInterval` was released. |
| 5. `npm run setup` in a tree without `node_modules` | PASS | Terminal from `npm run setup -- --no-register --no-skill --workspace %TEMP%\silka-e2e-ws` on a copy without `node_modules` or `.git`. Output: `Instalando dependencias`, `added 165 packages`, `Config válida`, `SETUP_EXIT 0`. Non-blocking warning: `DEP0190` (`shell: true`). It is not a `git clone`; it is the same failure to import `agent-rack` before installing. |
| 6. Concurrent writing and `steer` if the session is still alive | NOT TESTED | No `npm test` was run and two scriptures were not run at the same time. |
| 7. Tope of the text that returns to the manager, without hitting the stream | NOT TESTED | The smoke returned `LISTO` (5-68 characters). There was no long result. |
| 8. Raw logs in `~/.config/silka/logs/`, rotated, outside the repo | PASS | `ls ~/.config/silka/logs`: `last-codex.log` 3138 B, `last-cursor.log` 9670 B, `last-opencode.log` 5764 B (5:35–5:36 PM) and `last-opencode.log.1` 1283 B (5:34 PM). The 5:35 smoke did not rewrite `shims/logs/last-opencode.log` or `last-codex.log` (still at 4:46 PM). Left behind: `shims/logs/last-cursor.log`, 3.1 MB with `--force`: it is the corrector session, cut off before the fix (`@ 89652a1`). No token was planted to see the wording. |
| 9. `taskkill /T` when turning off the hub and killing the shim | NOT TESTED | The 8987 hub was not touched. No session was cancelled. |
| 10. Invalid model with a clear message | PASS | `last-opencode.log.1`: `opencode.exe run --format json -m modelo-que-no-existe-e2e`, `exit=1` and stdout `Invalid model reference: modelo-que-no-existe-e2e`. The status block of the following sessions stores `otros: opencode sin cambios — modelo 'modelo-que-no-existe-e2e' no existe par…` not the word `error`; it was not repeated for cursor or codex. |
| 11. Attribution: do not hang other files; if there is another task, "ambiguous" | NOT TESTED | A file was not created in parallel with a turn. |
| 12. Flechas del TUI con borrador | NOT TESTED | `silka ui` did not open. |
| 13. No file task says no change. | PASS | Same state line: `otros: opencode sin cambios — modelo 'modelo-que-no-existe-e2e' no existe par…`. |

## Regresiones

No new failure in what is out. The rest of the 29 cases of `docs/reports/e2e.md` was not repeated.

| Caso E2E | Outcome | Evidence |
|---|---|---|
| 1. Setup limpio | PASS | `SETUP_EXIT 0` (table, item 5). |
| 14. Invalid model | PASS | `modelo 'modelo-que-no-existe-e2e' no existe…` message in the state (item 10). |
| 29. `npm run smoke` | PASS | Terminal 23:34:43Z–23:36:19Z, exit 0. Codex 32 s, opencode 17 s, cursor 42 s, all three returned `isError=false` and wrote `hola "mundo" & 100%`. Sidecar: `EADDRINUSE` in 8987 and followed by stdio. The files `smoke-*.txt` in `sandbox/` contain that text. |
| 2–13, 15–28 | NO REPETIDO | The shell of this session does not run `npm run silka` or `node`. |

## Pending for round 2

1. **High, new.** In this run, Cursor with `workspace-write` rejected shell commands rather than prompting for confirmation. Only `ls` worked; `node --version` and `npm test` returned `Rejected:` even with the approval card. The local allowlist was `Shell(ls)`. Without `--force`, Cursor launched by the hub could not run tests, Git, or the child-process case. Items 2, 3, 4, 6, 7, 9, 11, and 12 and 26 regression cases were therefore untested.

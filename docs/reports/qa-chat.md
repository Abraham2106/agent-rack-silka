# QA: chat with agents and immediate shipping

Commit: `9f4191d` (`silka-roadmap`). No code was changed. The existing hub at `127.0.0.1:8987` (PID 11084) was left running. The test used `%TEMP%\silka-qa-chat` and a separate hub on port **18991**. The Codex and Claude configuration files were not modified.

## Veredicto

The tail, the reannade of the three agents and the Codex sandbox in `read-only` work: two messages come together and once, and the resumed shift cannot write.

The interrupt missed the 3-second target: the shim took 3.5 seconds when idle and 13.5 seconds during an active tool call. Esc did not reach the TUI.

If the hub falls, the tail is still on the record but the sessions are not: when you start again there is no one to deliver.

`npm test`: 21/21. `node --check` on 40 `.mjs`/`.js` files outside `node_modules` and `sandbox`: `NODE_CHECK_OK`. `npm run smoke`: exit 0 (codex 27 s, opencode 8 s, cursor 22 s, all three returned `isError=false`; output file: `hola "mundo" & 100%`). The sidecar reported `EADDRINUSE` on port 8987 and fell back to stdio.

## Criteria (section 5)

| Criterio | Outcome | Evidence |
|---|---|---|
| With an agent working, Enter leaves the message in line. It is seen and comes at the end of the shift even if the TUI is closed | PASS | On hub 18991, OpenCode session `b48265b4` ran `ping -n 12`. Two `silka send` calls with the TUI closed produced `en cola 7fdf010f …` and `en cola 83922dbb …`. `silka queue` listed both as `pending`. After the turn ended, the queue was empty and history held one user message containing `tú: anota ALFA` and `tú: anota BETA`. The TUI calls the same `sendToSession` (`src/silka/ui.mjs:256`). |
| Ctrl + Enter interrupts in less than 3 s and the agent responds with context, without redoing | FAIL | The context is: opencode `6fb44fe0`, `enviado ya d79c2d2e`. El reanude (`-s ses_e0432a63…`) replied `YA-AHORA — sí, ya había empezado el ping (… 20/20…). No lo relancé`. Time no: fake shim without tool, 3499 ms from the interruption file to the exit; with `tool_call` open, 13459 ms. Live, note is `01:51:42.575Z` y el evento `interrupt` es `01:51:45.955Z` (3,4 s). The top of the tool is 10 s (`src/silka/interrupt.mjs:9`) y el `taskkill` forzado espera 2 s (`shims/agent-shim.mjs:796`). |
| Same behavior in Codex, Cursor, OpenCode, and sessions launched by Claude | PASS | OpenCode: `-s ses_…` in `last-opencode.log`. Cursor session `83d13600` (`grok-4.7-medium-fast`), after `completed`, reported `enviado f35fbacd`; its log showed `--resume 37461b1d-5bef-4dd8-936f-db8b10716e72`. Codex used the same `thread_id` (`01a1fbcb-…`) on the second turn. On the bridge at port 18991, Claude's `silka_send` returned `en cola c39be978`. An OpenCode client calling it on that session received `silka_send no puede usarse sobre sesiones ajenas.` `isError=true`. |
| Several messages in line arrive together, in order, without losing or duplicating | PASS | Session `b48265b4` recorded one `user` event with `tú: anota ALFA` followed by `tú: anota BETA`. The queue recorded `messages: []` and `delivered`. The agent's summary was: `Anotado: ALFA y BETA (en ese orden).` |
| Claude sees the insertions in `silka_notes` and `silka_state` | PASS | `%TEMP%\…\hub\silka\notes.jsonl`: `tú → opencode b48265b4: anota ALFA` y `… BETA`, `kind: insertion`. The prompt of the turn of Cursor brings them in the status block: `tú → opencode b48265b4: anota ALFA`. The skill says so in `skills/delegate/SKILL.md:57-64`. |
| The chat is reconstructed the same as when closing and opening the TUI | PASS | `npm test`: `el historial se redacta, se guarda en jsonl y se reconstruye igual al reabrir`. In the pty, each opening of the TUI repainted the same history of the 8987 hub (tools and `── en cola ──`). The jsonl lives in `~/.config/silka/transcripts`, outside the repo. |

## Risks (section 6)

| # | Riesgo | Estado | Evidence |
|---|---|---|---|
| 1 | Interrupted step | MITIGATED | The shim did not terminate immediately during a tool call: 13.5 seconds versus 3.5 seconds while idle, a difference close to the 10-second limit (`interrupt.mjs:9`, `shims/agent-shim.mjs:791`). The resume prompt included `Revisa el estado de los archivos antes de seguir…` (`src/silka/queue.mjs:59`). On interrupt, `closeTurn` calls `finishTurn` (`shims/agent-shim.mjs:688`, `src/silka/state.mjs:364`). |
| 2 | Race conditions | MITIGATED | Two messages, one delivery (`delivered` with two id, unrepeated). `npm test`: `la cola persiste, agrupa y se entrega una sola vez` and `la orden de interrupción, la entrega única`. Cursor already `completed`, `send --now` printed `enviado` not `enviado ya` (`commands.mjs:163`). |
| 3 | Dependencia de agent-rack | MITIGATED | `package.json:26` fixed `agent-rack` `0.12.1`. Resume after `completed` worked in Cursor (`--resume`) and Codex, (same threat). |
| 4 | Resume fails in some agent | PARTIAL | The three resumed in this past. If `sendInput` fails, the dispatcher only writes in stderr and returns the lot to `pending` (`src/silka/dispatch.mjs:32-36`). There is no notice in the chat or explicit fall to "only tail." |
| 5 | Ctrl + Enter is not detected | MITIGATED | Pty 120×35, `CI` quitado. Alt+Enter (`\x1b\r`), kitty (`\x1b[13;5u`) y modifyOtherKeys (`\x1b[27;5;13~`), with the empty box, painted `El mensaje está vacío.` Help and foot show `alt+enter`. |
| 6 | Costo en tokens | MITIGATED | The chat header says `0 interrupciones` (`src/silka/ui/chat.mjs:101-103`). `6fb44fe0`'s history has `kind: interrupt`. |
| 7 | Instrucciones contradictorias | MITIGATED | Insertions in `notes.jsonl` and in the block that the next agent received. `skills/delegate/SKILL.md:64`: do not contradict an unasked `tú → agente` insertion. |
| 8 | The hub has been | PARTIAL | `GAMMA` (`c39be978`) followed `pending` on disk after killing 18991. By starting again: `No hay sesiones.` and `pending` itself. The tail survives; agent-rack sessions do not, and the dispatcher has no one to deliver (`src/silka/dispatch.mjs:14-21`.) |
| 9 | Datos sensibles | PARTIAL | The history is out of the repo (`src/silka/paths.mjs:6`). A prompt with `sk-FAKE1234567890TOKEN` came out as `[redactado]` and the secret is not in the jsonl. No retention and `silka clean`: `src/silka/cli.mjs` does not record that command. |
| 10 | Nivel A inestable | MITIGATED | There is no live shipment. Just interruption and tail (decision 7.4). |
| 11 | Slow TUI | PARTIAL | On a 120 × 35 terminal with 20 sessions on hub 8987, the first frame appeared at **2075 ms** with zero sessions; all 20 appeared at **3424 ms**. The previously reported 15-second delay was not reproduced. The list is rendered after `tick` (`src/silka/ui.mjs:215`) completes `refreshConflicts` (`ui.mjs:179`, `state.mjs:326`) and `workspaceReport` (`state.mjs:474`). Both spawn Git synchronously (`state.mjs:96-97`, 20-second timeout). `repoInfo` calls Git three times, and `formatBlock` (`state.mjs:207`) repeats those calls. Virtual rendering (`ui/chat.mjs:84`) does not remove that wait. |

## Decisions (section 7)

Enter queues the message. With an agent running, `silka send` without `--now` printed `en cola` (queued). Alt+Enter and the kitty and modifyOtherKeys variants of Ctrl+Enter all invoked immediate send in the test terminal. Claude could use `silka_send` with or without `now`; an OpenCode client could not use it on a session that it did not own.

## Codex, resume y sandbox

First shift: `node shims/agent-shim.mjs codex exec --json --skip-git-repo-check --sandbox read-only`, threaten `01a1fbcb-0c6a-7ea1-8217-d42f44340fd0`. Second shift, the same args with `resume` in front. The log of the resumed shift:

`exec resume --json --skip-git-repo-check -c sandbox_mode="read-only" 01a1fbcb-…`

`--sandbox` does not appear. The agent responded `BLOQUEADO`. `escrito-ro.txt` was not created.

## TUI (node-pty, 120×35)

With `CI=1` (the value of this process) Ink is not interactive and does not paint. The key tests go with `CI` removed. Enter the alternative screen (`\x1b[?1049h`). `q` from the list writes `\x1b[?1049l`. The highest frame counted on the pty was 35 lines, equal to the high, without passing.

| Tecla | What did he do? |
|---|---|
| `?` | Open the aid (`Ayuda abierta. esc cierra.` and shortcut text). |
| Esc | It does not close the aid, it does not close a state and does not delete the draft: after Esc, the composer was still in `› x`. |
| `q` en la ayuda | Get back on the list. |
| `q` in the list | Sale (`?1049l`). |
| `e` | Open the state (`Estado del proyecto · e o esc vuelve`). |
| Ctrl+B | Hide the list: the header passes to `20 sesiones   chat` and the chat occupies the width. |
| Enter (empty box) | The tail continued in `vacía`. |
| Alt+Enter, Ctrl+Enter kitty y modifyOtherKeys | With the empty box, all three paint `El mensaje está vacío.` Do not collate. |
| ↑ en la primera fila | It does not change the selection (there was no new frame). |
| PgUp / PgDn | There's a new frame. I couldn't distinguish a history jump: the window was still showing the end. |

## Findings

1. **Alta.** Interrupting passes 3 s even if there is no tool. `shims/agent-shim.mjs:796` awaits 2 s before the forced `taskkill`; if there is a tool, the `src/silka/interrupt.mjs:9` cap is added. Fix: in Windows kill the tree with `/F` immediately, and lower the cap if the 3 s criterion orders over 10.
2. **Alta.** Esc does not reach Ink. `src/silka/keys.mjs:85` retains a loose `\x1b` (`HOLD_RE`, line 6) without a deadline, pending a CSI. I fix: if the retained is only Esc, release it at ~ 40 ms.
3. **Media.** The list awaits `git` before painting (`src/silka/ui.mjs:177-215`). Arrangement: `setSessions` as soon as `listSessions` responds; conflicts and workspace report on the following tick.
4. **Media.** Reset the empty hub sessions and leave the orphan tail (`src/silka/dispatch.mjs:14-21`). `GAMMA` follows `pending`. Fix: when you start, if there is no session for that id, leave the message and say it in the log and chat the next time it exists; or continue the sessions.
5. **Media.** A failed `sendInput` is not seen in the chat (`src/silka/dispatch.mjs:34`). Fix: a `interrupt` or `status` event in the history with the error, and continue in line.
6. **Baja.** There is no `silka clean` record retention. I fix: a command that erases `transcripts/` older than a number of days, read from the config.
7. **Baja.** With open help, `q` does not come out (`src/silka/ui.mjs:436`) although the foot continues to say `q salir`. Fix: in the aid, `q` comes out and Esc closes, as the foot says.

## Top five fixes

1. La interrupción tarda 3,5 s en vacío y 13,5 s con herramienta (`shims/agent-shim.mjs:796`, `src/silka/interrupt.mjs:9`).
2. Esc is held and does not delete or close (`src/silka/keys.mjs:85`).
3. The TUI shows `0 sesiones` until the `git` (`src/silka/ui.mjs:215`) is finished.
4. When the hub restart the tail is not delivered (`src/silka/dispatch.mjs:14`).
5. A failure to resume only comes from stderr (`src/silka/dispatch.mjs:34`).

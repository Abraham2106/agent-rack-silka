Rol: QA of the "chat with agents and immediate shipping" functionality. DO NOT correct code. Check with real evidence and write a report.

Read the specification `docs/specs/chat-and-immediate-send.md`, especially section 5 (acceptance criteria), 6 (the 11 risks with mitigation) and 7 (decisions). HEAD of the branch `silka-roadmap`.

What to verify:
1. Each acceptance criterion in section 5, one by one: PASA or FALLA, with evidence (command and short output).
2. Each of the 11 risks in section 6: is mitigation implemented and works? MitiGED, PARTIAL or NO, with evidence. In particular:
   - half-step: the shim expects the tool to be finished in progress, with a top of 10 s;
   - racing: to interrupt just when the shift ends alone; you and "claude" sending at the same time; nothing is delivered twice;
   - agent-rack dependence: resume after completed;
   - to resume to work in the three agents;
   - cost in tokens: the chat shows the interruption counter;
   - contradictory instructions: the insertions are in `silka_notes` and `silka_state`, and the skill explains it;
   - sensitive data in the history: drawn up outside the repo;
   - TUI performance: when it is opened today it takes about 15 s to show the sessions. It measures time and finds the cause (file: line).
3. Section 7 decisions: Enter cola, Ctrl + Enter and Alt + Enter already send, and Claude can use `silka_send` with `now`. A subagent should NOT be able to use `silka_send` on other sessions.
4. Security of Codex summary: the resumed shift retains the sandbox (`-c sandbox_mode=...`). Check it with `read-only`: it must not be able to write.
5. The TUI, really. You don't have an interactive terminal, so handle it with `node-pty` (already in node _ modules as a agent-rack dependence):
   - Throw it in a 120x35 pty and read the output;
   - verifies that it enters and leaves the alternative screen (`\x1b[?1049h` and `\x1b[?1049l`) and that the height never passes the rows;
   - sends keys: Enter, Alt + Enter (`\x1b\r`), Ctrl+Enter en formato kitty (`\x1b[13;5u`) y en modifyOtherKeys (`\x1b[27;5;13~`), ↑, Esc, `?`, `e`, Ctrl+B, PgUp/PgDn y `q`;
   - Check that each one does what the help says.

Reglas:
- Do not modify the repo, except your report. For testing use `sandbox/` or a temporary folder.
- The 8987 hub is alive and your session runs inside it. Don't turn it off, don't restart it or kill no processes. For interruptions use a test hub in OTHO port (temporary config) and turn it off at the end.
- Do not touch external configs. Use quick models (`grok-4.7-medium-fast` cursor, default opencode).
- No dejes procesos vivos tuyos al terminar.
- `npm test`, `node --check` y `npm run smoke` deben pasar.

Delivery: `docs/reports/qa-chat.md` with:
- 3-line verdict;
- acceptance criteria table;
- risk table;
- new findings with severity, file: line and suggested arrangement;
- "Top five fixes".

It responds in 8 lines or less with the count (X/Y criteria, reduced risks X/11) and the most serious.

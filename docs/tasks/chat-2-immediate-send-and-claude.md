Task: implement Part 2 of the "chat with agents and immediate shipping" functionality and correct the TUI's render.

Specification: `docs/specs/chat-and-immediate-send.md`. Part 1 is already made: history, chat view, `src/silka/ui/` in modules, and the tail in the hub with dispatcher. Read the current code before changing it.

0. FIRST, render to full screen as Claude Code (https://code.claude.com/docs/en/fullscreen) and Antigravity.
   - Today each update of the TUI leaves a trace of old pictures on the scrollback of the terminal, rather than redrawing in place.
     - `render(<App/>, { alternateScreen: true })` (Ink 8 supports it), so the terminal is restored when it comes out with `q` or Ctrl + C, even if there is an error;
     - the layout stop is exactly `stdout.rows`, never passed, because if you pass Ink it will get the screen dirty again;
     - redibujar al redimensionar (`resize`);
     - the fixed entry box below and the fixed header above;
     - the chat makes scroll DENTRO of the app: PgUp/PgDn, mouse wheel if Ink allows, Home/End and autoscroll at the end unless the user has uploaded;
     - without blinking: do not update the state more than 10 times per second; group the polling events.
   - With `SILKA_NO_FULLSCREEN=1`, the TUI returns to the current mode.
   - Test: Open the TUI with an active session for 30. When you leave, the scrollback of the terminal should not have repeated pictures.

1. "Send already '(level B of section 3.1, component 4 of section 3.2):
   - The TUI or `silka send <id> "…" --now` writes an interruption order in `~/.config/silka/interrupt/<pid-del-shim>`. The pid is in `.silka/tasks.json`
   - The shim monitors that order and waits for the current tool to be finished (at least 10 s, so as not to cut a file in half).
   - Then stop the agent and his tree (`signalProcessTree` / `killTracked` already exists) and finish the shift with the summary "interrupted by the user" and normal output. DO NOT use the agent-rack cancel, because it does not allow to resume.
   - Next, the dispatcher delivers the message plus everything that is glued, with `sendInput`, to the MISMA conversation. The text says "User message (has priority over previous instructions):... Check the status of the files before following; continue from where you went without redoing what is already right."
   - If the shift was already over, it is sent as a normal shift. Lock per session and a single delivery.
   - `steer` queda como alias de `send --now`.
2. Keyboards in the chat entry box:
   - Enter the line, as it is.
   - **Ctrl + Enter sends ya**, and **Alt + Enter** is its always active alternate.
   - To detect Ctrl + Enter, activate the extended keyboard protocol (`CSI > 1 u` or `modifyOtherKeys`) where the terminal supports it, and restart it when it comes out. Try Windows Terminal.
   - With ↑ a message is selected in line; Ctrl + Enter or Alt + Enter takes it out of line and sends it already; Esc erases it.
   - The help (`?`) and shortcut line show all this.
   - In the chat, the messages sent already carry and the glued ones.
3. Claude as manager. New `silka_send({sessionId, text, now})` bridge tool:
   - `now:true` interrupts just like Ctrl + Enter, and the author is left as "claude."
   - User insertions (you → agent) appear in `silka_notes` and `silka_state`.
   - Update `skills/delegate/SKILL.md` to explain when to use `silka_send`: to correct the agent or at the user's request. Use `now` only if the agent is on the wrong track; otherwise queue the message. Do not override a user's intervention without asking.
4. It shows in the chat how many interruptions the session takes, because to resume costs tokens.

Reglas:
- The 8987 hub is alive and your session runs inside it. Don't turn it off, don't restart it or kill no processes. To test interruptions, use a test hub in OTHO port (temporary config with different `port`) and turn it off at the end.
- Don't touch external configs, don't leave your living processes at the end.
- Tests con `node:test`:
  - the order of interruption;
  - the shim will wait for the tool to finish, with its cap;
  - the delivery of tail and message together;
  - que nada se entregue dos veces;
  - el alias `steer`;
  - `silka_send` con y sin `now`;
  - permissions: a subagent cannot use `silka_send` on other people's sessions;
  - the parseus of Ctrl + Enter and Alt + Enter.
  `npm test` debe pasar completo.

Real test (with the test hub), in the TRES agents (codex, cursor with `grok-4.7-medium-fast`, opencode): it launches a long task, links a message and then sends another with "send already." The agent must respond to both with context, mentioning what he had already done and without starting from scratch. It scores the time from that you send until the agent reacts. Then `npm run smoke` and `node --check`.

When it is finished it responds in 12 lines or less: files, result per agent (reaction in seconds and if it maintained the context), tests, which did not work.

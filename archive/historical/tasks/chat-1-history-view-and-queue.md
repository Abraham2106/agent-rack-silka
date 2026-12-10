Task: implement Part 1 of the "chat with agents and immediate sending" feature.

Complete specification (read whole before you start): `docs/specs/chat-and-immediate-send.md`. The decisions in section 7 are already made.

This part covers tasks 1, 2 and 3 of Section 4:
1. Conversation history in the shim (`~/.config/silka/transcripts/<session>.jsonl`), written as the logs. Also the capture and keeping of the id of conversation of each agent: Codex, Cursor chat, and OpenCode session. See `.silka/tasks.json`.
   - The history needs sessionId agent-rack. Today the shim does not know it, so it resolves the association turn ↔ session in a robust way. `matchTaskSession` already exists in `state.mjs` and explains in the code how they are associated.
2. Chat view in the TUI, reading only.
   - When selecting an agent, the right panel shows the conversation as in section 2.1:
     - autor por mensaje;
     - 1-line tools, expansible with Enter;
     - the status of the agent;
     - the "queued" section.
   - Ctrl + B hides the list and `/` searches. Auto-scroll unless the user comes up.
   - Separa `src/silka/ui.mjs` in modules within `src/silka/ui/` (list, chat, entry, state, help) without losing what already works: `n`, `c` with confirmation, `m`, `e`, `?`, `q`. Renderiza solo lo visible.
3. Queue in the hub, in `~/.config/silka/queue/<session>.json` (use `lock.mjs` and the atomic writing that already exists).
   - He adds a dispatcher who, when the session is over, delivers everything in a message, in order and with its author, with `sendInput` (resumes the same conversation).
   - The dispatcher runs next to the hub (`silka hub`) and works with the TUI closed.
   - Deliver only once (go for message). If it crashes, on startup it retakes the on-disk queue.
   - CLI: `silka send <id> "…"` encola and `silka queue <id> [--clear]` shows or empties the queue.
   - Today the TUI is in memory.

Do not "send now," Ctrl + Enter, `silka_send` or the interruption. That's part 2. But leave the entry box ready: Enter queues, ↑ edits the last attached message and Esc deletes it.

Reglas:
- The 8987 Hub is alive and your session runs inside it. Do not turn it off, do not restart it or kill no processes. If the dispatcher requires to change how to start the hub, apply it to the code; it will be used in the next boot. Try it with a hub in ANOTHER port, with a time config copied from `agent-rack.config.json` and `port` different, and turn it off at the end.
- No toques configs externas.
- At the end, don't leave any live processes you've launched.
- Tests with `node:test`: history (format, writing, reconstruction), queue (order, grouping, exactly-once delivery, persistence) and turn ↔ session association. `npm test` must pass complete.

Prueba: `npm test`, `node --check` en todo, `npm run smoke`, and a manual test with the test hub:
- an opencode session with two attached messages while running, which must arrive together at the end of the turn;
- the reconstructed chat after closing and opening the TUI.

When you finish it responds in 10 lines or less: files, what you tried, what worked and what didn't, and what was ready for part 2.

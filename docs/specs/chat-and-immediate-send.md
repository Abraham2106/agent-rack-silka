# Functionality: chat with agents and immediate shipping (Ctrl + Enter)

State: proposal, pending approval.

## 1. What resolves

Today, when Claude (or you) launches several subagents, you can see them in the TUI, but talking to them is clumsy:
- `send` only queues, and the message comes when the agent ends the full shift, which can be 20 minutes;
- `steer` fixes faster, but opens a new session and the agent loses all its context;
- There is no conversation view: you see loose steps, not dialogue.

Objetivo: **hablarle a cualquier agente mientras trabaja, como en Claude Code**What you write is in default queue, and with Ctrl + Enter it is already in place. The agent continues to work with your instruction without losing what he was carrying.

## 2. Experiencia

### 2.1 Vista de chat
When selecting an agent in the TUI, the right panel becomes a conversation:

```
┌ codex · gpt-6.1-sol · por claude · 4m12s ─────────────────────────────┐
│ claude  Add pagination to /users with tests                            │
│ codex   Voy a revisar el endpoint y los tests actuales.               │
│   → read src/api/users.ts                                             │
│   ✓ edit src/api/users.ts  (+42 −3)                                   │
│   $ npm test -- users      12 passed                                  │
│ tú      use cursor-based pagination, not offsets                    ⚡ sent now   │
│ codex   Entendido, cambio a cursor-based.                             │
│   ◌ editando src/api/users.ts…                                        │
│ ── en cola ──────────────────────────────────────────────────────     │
│ tú      add a test for an empty page                       ⏳         │
├───────────────────────────────────────────────────────────────────────┤
│ › message Codex…   enter: queue · ctrl+enter: send now · ↑ edit │
└───────────────────────────────────────────────────────────────────────┘
```

- **Author of each message: ** claude, you or other agent.
- **Tools: ** each occupies 1 line. Enter it over the line and display the diff or output.
- **State of the agent, always visible:** thinking, using a tool, waiting for shift or finished.
- **pending messages: ** are seen at the end, low "in line."
- **Attacks: ** Ctrl + B hides the list of agents (full screen chat) and `/` search the chat.

### 2.2 Teclas
| Action | Agente trabajando | Agente quieto |
|---|---|---|
| Enter | Queue (⏳) | Send as new turn |
| Ctrl+Enter (alterno: Alt+Enter o Ctrl+S) | **Send ya**: interrupt the current step and resume the same conversation with your message | Igual que Enter |
| ↑ with empty box | Recover the last message in line to edit | History of what you wrote |
| Ctrl + Enter on a queue message (selected with ↑) | He's getting it out of his tail and sending it now. | — |
| It's about a queue message. | It removes it from the tail | — |
| Ctrl+N | Note for the manager (Claude), without touching the agent | Igual |

### 2.3 Delivery rules
- If there are several messages in line at the end of the shift, they are delivered together in a single message, in order and with its author.
- "Send now" delivers your **mas** message all in line, so that you do not skip previous instructions.
- What you insert has explicit priority in the text: "User message (has priority over previous instructions)."
- Claude is found out: each insertion is in the shared state and in `silka_notes` ("you → codex 3f2a: use cursor-based"). `delegar` slill tells you not to contradict it without asking.

### 2.4 Claude sessions
It works the same way with the sessions Claude created by the bridge. You speak directly to the subagent, and Claude sees the change when it reviews.

## 3. How it works inside

### 3.1 Shipping levels (Silka chooses the best available per agent)
| Nivel | Mecanismo | Agentes | Estado |
|---|---|---|---|
| A. En vivo | The message goes in without stopping the agent; he takes it in his next step. | OpenCode (`opencode serve` + API), Codex (`app-server`), Claude Code (`--input-format stream-json`) | **Por verificar**. Fase opcional |
| B. Interrumpir y retomar | The current step is stopped and resumed **the same conversation** con el mensaje | Codex (`exec resume`), Cursor (`--resume`), OpenCode (`-s`) | Base de esta funcionalidad |
| C. Cola | It is delivered at the end of the shift | Todos | It already exists; it moves to the hub |

### 3.2 Componentes
1. **Conversation History **, `~/.config/silka/transcripts/<session>.jsonl`.
   - Save your shifts (who asked for what), agent messages, tools, insertions and interruptions.
   - It is written by the shim, which sees everything. It survives the resumes (each shift is a new process) and at the rebeginnings of the TUI.
2. **Id of conversation by session.**
   - The shim already receives the threat of Codex, el chat de Cursor and the meeting of OpenCodeand keeps them in `.silka/tasks.json` and in the record.
3. **Cola en el hub.**
   - He lives in `~/.config/silka/queue/<session>.json`, with atomic writing and lock (already existing).
   - A **oferhador** delivers the tail when the shift ends. It runs in the `silka hub` process, so you have to wrap agent-rack instead of just throwing it, or in a brother process.
   - It works with the TUI closed.
4. **Shim.** interruption channel
   - The TUI or `silka send --now` writes an order in `~/.config/silka/interrupt/<pid-del-shim>`. The pid is already in `.silka/tasks.json`
   - The shim monitors that order. When it sees it, it stops only the agent and his process tree (already exists: `taskkill /T` and orphan tracking) and ends the shift with the summary "interrupted by the user" and a normal output code.
   - It does not use the agent-rack cancel, because agent-rack does not allow to resume a cancelled session.
   - When the shift is closed, the dispatcher immediately sends the message with `sendInput`, which resumes the same conversation.
5. **Vista de chat del TUI.**
   - Read the record and update it live.
   - Add the entry box with visible tail, edition with ↑ and Ctrl + Enter.
   - Today `ui.mjs` is large. It should be separated into `ui/` (list, chat, entry, status).
6. **Ctrl + Enter.** Detection
   - Activate the extended keyboard protocol (kitty or `modifyOtherKeys`) where the terminal supports it.
   - Always offer an alternate shortcut (Alt + Enter or Ctrl + S) and show it in the help.
7. **CLI.**
   - `silka send <id> "…"`: encola.
   - `silka send <id> "…" --now`: send now.
   - `silka queue <id>`: ver la cola. `--clear`: vaciarla.
   - `steer` is removed, which is left as `send --now` alias.
8. **MCP for Claude Code.**
   - `silka_send({sessionId, text, now})`, so that Claude can also correct a subagent without waiting.
   - `silka_notes` includes user insertions.

## 4. What to do (suggested order)

| # | Trabajo | Size |
|---|---|---|
| 1 | Conversation history in the shim (format and writing) and capture of the id of conversation | M |
| 2 | TUI chat view, reading only (with `ui.mjs` refactor in modules) | L |
| 3 | Hubbed tail with dispatcher; `silka send` / `silka queue` | M |
| 4 | Shim interruption channel with "send already" (level B) in the three agents | M |
| 5 | Inbox: visible tail, ↑ to edit, Ctrl + Enter with alternate shortcut, Esc | M |
| 6 | `silka_send` and the visible insertions for Claude; update the `delegar` skill | S |
| 7 | Tests (`node:test`) plus a round of E2E and verification as in the QA phase | M |


They are 7 delegated tasks, with the same mechanics as before: one agent per task, review and commit per task, and E2E at the end.

## 5. Acceptance criteria
- With an agent working, Enter leaves the message in line. It is seen in the chat and comes at the end of the shift, even if the TUI is closed.
- Ctrl + Enter (or alternate shortcut) interrupts in less than 3 s, and the agent responds to your **con message context **: he mentions what he had already done and does not redo it.
- It works the same in Codex, Cursor and OpenCode as well as in Claude-released sessions.
- Several messages in queue arrive together and in order. No message is lost or delivered twice.
- Claude ve tus inserciones en `silka_notes` / `silka_state`.
- The chat is reconstructed equally after closing and opening the TUI.

## 6. Risks

| Riesgo | Impacto | Probabilidad | Mitigation |
|---|---|---|---|
| **Paso half-way by interrupting **: a file written in half, a cut-off installation or a interrupted test | Alto | Media | The resumption message says to review the state before following. It is interrupted only between tools when the stream allows it (wait at the end of the current tool, with a top of about 10 s). The shared state marks the files touched at that step. |
| **Carrieras**: interrupt just when the agent ends up alone, or two people sending at the same time (you and Claude) | Medio | Media | Lock per session in the tail, delivery with id and only once. If the shift is over, "send already" becomes a normal shift. |
| **Dependencia de agent-rack**: to resume after `completed`/`failed` and not after `cancelled` is an internal behavior that can change when updating | Medio | Baja-media | Set the version (already in 0.12.1) and an E2E test to cover it. Plan B: Silka continues directly with the id of conversation, without going through `sendInput`. |
| **Resume fails in some agent**: for example Cursor `--resume` with stream-json, or OpenCode `-s` on a different server | Medio | Media | Check each agent before you promise it. If it fails, it falls to level C (tail) and warns in the chat. |
| **Ctrl+Enter no se detecta** at the user terminal (many send the same as Enter) | Bajo | Alta | Always active and visible alternate shortcut. Try Windows Terminal, VS Code and iTerm. |
| **Cost in tokens**: each interruption resumes the conversation and the agent reloads its context, so to interrupt it then comes expensive | Medio | Media | The default tail groups messages. Show in the chat how many interruptions the session takes. "Send already" is the exception, not the norm. |
| **Contradutory Directions** between you and Claude, without Claude knowing | Medio | Media | The insertions remain in the state and in the user's priority notes. The skill forces Claude to respect them or to ask you. |
| **The hub will have ** (tail and dispatcher) state: if it falls, the tail will wait | Bajo | Baja | The tail persists in disk and the dispatcher takes it back when starting. |
| **Sensitive data in the ** (prompts, command outputs) | Medio | Media | The history lives in `~/.config/silka` (outside the repo), written as the logs, with configurable retention and `silka clean`. |
| **The live level A does not exist or is not set ** in any of the harness | Bajo | Media | It is optional. The complete functionality is delivered with B and C. |
| **El TUI becomes complex and slow ** with long histories | Bajo | Media | Virtualize the render (only visible), load the history in parts and separate `ui.mjs`. |

## 7. Decisiones (tomadas)
1. **Enter encola and Ctrl + Enter sends ya**, as in Claude Code.
2. **Alt+Enter es el atajo alterno** of Ctrl + Enter, always active and visible in the aid.
3. **Claude can also send and interrupt** a los sub-agentes con `silka_send({now:true})`. It does so when you detect that you sent something wrong, or when the user asks you ("what you sent to codex is wrong, run it.") `delegar` document when to do it.
4. **The live A level is left out. ** Only what the harness support today in headless is used: to interrupt and retake (B) and tail (C). Task 8 is eliminated.

## 8. Out of scope
- Editing delivered messages.
- Branch conversations to try two different instructions from the same point.
- Chat with several agents at once (broadcast). It can be added later on the same tail.

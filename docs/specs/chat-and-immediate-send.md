# Feature: chat with agents and immediate sending (Ctrl + Enter)

State: proposal, pending approval.

## 1. What it solves

Today, when Claude (or you) launches several subagents, you can see them in the TUI, but talking to them is clumsy:
- `send` only queues, and the message arrives when the agent ends its full turn, which can take 20 minutes;
- `steer` is faster, but opens a new session and the agent loses all its context;
- There is no conversation view: you see loose steps, not dialogue.

Goal: **talk to any agent while it works, as in Claude Code**. What you write queues by default, and Ctrl + Enter sends it immediately. The agent continues to work with your instruction without losing what he was carrying.

## 2. Experience

### 2.1 Chat view
When selecting an agent in the TUI, the right panel becomes a conversation:

```
┌ codex · gpt-6.1-sol · from claude · 4m12s ─────────────────────────────┐
│ claude  Add pagination to /users with tests                            │
│ codex   I'll check the endpoint and the current tests.               │
│   → read src/api/users.ts                                             │
│   ✓ edit src/api/users.ts  (+42 −3)                                   │
│   $ npm test -- users      12 passed                                  │
│ tú      use cursor-based pagination, not offsets                    ⚡ sent now   │
│ codex   Got it, switching to cursor-based.                             │
│   ◌ editing src/api/users.ts…                                        │
│ ── queued ──────────────────────────────────────────────────────     │
│ tú      add a test for an empty page                       ⏳         │
├───────────────────────────────────────────────────────────────────────┤
│ › message Codex…   enter: queue · ctrl+enter: send now · ↑ edit │
└───────────────────────────────────────────────────────────────────────┘
```

- **Author of each message: ** claude, you or other agent.
- **Tools:** each takes 1 line. Hovering over it expands the line and shows the diff or output.
- **Agent state, always visible:** thinking, using a tool, waiting for its turn to end, or finished.
- **Pending messages:** shown at the end, under "queued."
- **Shortcuts:** Ctrl + B hides the agent list (full-screen chat) and `/` searches the chat.

### 2.2 Keys
| Action | Agent working | Agent idle |
|---|---|---|
| Enter | Queue (⏳) | Send as new turn |
| Ctrl+Enter (alternate: Alt+Enter or Ctrl+S) | **Send now**: interrupt the current step and resume the same conversation with your message | Same as Enter |
| ↑ with empty box | Recover the last queued message to edit | History of what you wrote |
| Ctrl + Enter on a queue message (selected with ↑) | It takes it out of the queue and sends it now. | — |
| ↑ on a queued message. | It removes it from the queue | — |
| Ctrl+N | Note for the manager (Claude), without touching the agent | Same |

### 2.3 Delivery rules
- If several messages are queued, they are delivered together at the end of the turn in a single message, in order and with their author.
- "Send now" delivers your most urgent message, jumping the queue without skipping previous instructions.
- What you insert has explicit priority in the text: "User message (has priority over previous instructions)."
- Claude finds out: each insertion is in the shared state and in `silka_notes` ("you → codex 3f2a: use cursor-based"). The `delegar` skill tells Claude not to contradict it without asking.

### 2.4 Claude sessions
It works the same way with the sessions Claude created by the bridge. You speak directly to the subagent, and Claude sees the change when it reviews.

## 3. How it works inside

### 3.1 Sending levels (Silka chooses the best available per agent)
| Level | Mechanism | Agents | Status |
|---|---|---|---|
| A. Live | The message goes in without stopping the agent; it picks it up at its next step. | OpenCode (`opencode serve` + API), Codex (`app-server`), Claude Code (`--input-format stream-json`) | **To verify**. Optional phase |
| B. Interrupt and resume | The current step is stopped and **the same conversation** resumes with the message | Codex (`exec resume`), Cursor (`--resume`), OpenCode (`-s`) | Baseline for this feature |
| C. Queue | It is delivered at the end of the turn | All | Already exists; it moves to the hub |

### 3.2 Components
1. **Conversation History **, `~/.config/silka/transcripts/<session>.jsonl`.
   - Save your turns (who asked for what), agent messages, tools, insertions and interruptions.
   - It is written by the shim, which sees everything. It survives restarts (each turn is a new process) and TUI restarts.
2. **Conversation id per session.**
   - The shim already receives the Codex thread id, the Cursor chat id and the OpenCode session id, and keeps them in `.silka/tasks.json` and in the registry.
3. **Queue in the hub.**
   - He lives in `~/.config/silka/queue/<session>.json`, with atomic writing and lock (already existing).
   - A **dispatcher** delivers the queue when the turn ends. It runs in the `silka hub` process, so agent-rack must be wrapped instead of just launched, or in a sibling process.
   - It works with the TUI closed.
4. **Shim.** Interruption channel
   - The TUI or `silka send --now` writes an interrupt order in `~/.config/silka/interrupt/<shim-pid>`. The pid is already in `.silka/tasks.json`
   - The shim monitors that interrupt order. When it sees it, it stops only the agent and its process tree (already exists: `taskkill /T` and orphan tracking) and ends the turn with the summary "interrupted by the user" and a normal exit code.
   - It does not use the agent-rack cancel, because agent-rack does not allow to resume a cancelled session.
   - When the turn ends, the dispatcher immediately sends the message with `sendInput`, which resumes the same conversation.
5. **TUI chat view.**
   - Read the history and update it live.
   - Add the entry box with a visible queue, editing with ↑ and Ctrl + Enter.
   - Today `ui.mjs` is large. It should be separated into `ui/` (list, chat, entry, status).
6. **Ctrl + Enter.** Detection
   - Activate the extended keyboard protocol (kitty or `modifyOtherKeys`) where the terminal supports it.
   - Always offer an alternate shortcut (Alt + Enter or Ctrl + S) and show it in the help.
7. **CLI.**
   - `silka send <id> "…"`: queues the message.
   - `silka send <id> "…" --now`: send now.
   - `silka queue <id>`: shows the queue. `--clear`: empties it.
   - `steer` is removed, which is left as `send --now` alias.
8. **MCP for Claude Code.**
   - `silka_send({sessionId, text, now})`, so that Claude can also correct a subagent without waiting.
   - `silka_notes` includes user insertions.

## 4. What to do (suggested order)

| # | Work | Size |
|---|---|---|
| 1 | Conversation history in the shim (format and writing) and conversation-id capture | M |
| 2 | TUI chat view, reading only (with `ui.mjs` refactor in modules) | L |
| 3 | Hub queue with dispatcher; `silka send` / `silka queue` | M |
| 4 | Shim interruption channel with "send now" (level B) in the three agents | M |
| 5 | Inbox: visible queue, ↑ to edit, Ctrl + Enter with alternate shortcut, Esc | M |
| 6 | `silka_send` and the visible insertions for Claude; update the `delegar` skill | S |
| 7 | Tests (`node:test`) plus a round of E2E and verification as in the QA phase | M |


They are 7 delegated tasks, with the same mechanics as before: one agent per task, review and commit per task, and E2E at the end.

## 5. Acceptance criteria
- With an agent working, Enter leaves the message queued. It is seen in the chat and arrives at the end of the turn, even if the TUI is closed.
- Ctrl + Enter (or alternate shortcut) interrupts in less than 3 s, and the agent responds in context: it mentions what it had already done and does not redo it.
- It works the same in Codex, Cursor and OpenCode as well as in Claude-launched sessions.
- Several messages in queue arrive together and in order. No message is lost or delivered twice.
- Claude can see your insertions in `silka_notes` / `silka_state`.
- The chat is reconstructed identically after closing and reopening the TUI.

## 6. Risks

| Risk | Impact | Probability | Mitigation |
|---|---|---|---|
| **Mid-step interruption**: a half-written file, a cut-off install or an interrupted test | High | Medium | The resume message says to review state before continuing. Interruption happens only between tools when the stream allows it (wait for the current tool, cap ~10 s). Shared state marks files touched at that step. |
| **Races**: interrupting just as the agent ends on its own, or two people sending at once (you and Claude) | Medium | Medium | Lock per session in the queue, idempotent exactly-once delivery. If the turn is over, "send now" becomes a normal turn. |
| **Dependence on agent-rack**: resuming after `completed`/`failed` (not after `cancelled`) is internal behavior that can change when agent-rack is updated | Medium | Low-medium | Pin the version (already 0.12.1) and cover it with an E2E test. Plan B: Silka continues directly with the conversation id, without `sendInput`. |
| **Resume fails on some agent**: e.g. Cursor `--resume` with stream-json, or OpenCode `-s` on a different server | Medium | Medium | Check each agent before promising it. If it fails, fall back to level C (queue) and warn in the chat. |
| **Ctrl+Enter is not detected** at the user's terminal (many terminals send it as plain Enter) | Low | High | Always active and visible alternate shortcut. Try Windows Terminal, VS Code and iTerm. |
| **Cost in tokens**: each interruption resumes the conversation and the agent reloads its context, so interrupting then becomes expensive | Medium | Medium | The default queue groups messages. Show in the chat how many interruptions the session has taken. "Send now" is the exception, not the norm. |
| **Conflicting directions** between you and Claude, without Claude knowing | Medium | Medium | The insertions remain in the state and in the user's priority notes. The skill forces Claude to respect them or to ask you. |
| **Hub state loss** (queue and dispatcher): if it falls, the queue waits | Low | Low | The queue persists on disk and the dispatcher retakes it on startup. |
| **Sensitive data at rest** (prompts, command outputs) | Medium | Medium | The history lives in `~/.config/silka` (outside the repo), written as the logs, with configurable retention and `silka clean`. |
| **Live level A does not exist or is not implemented** in any harness | Low | Medium | It is optional. The feature ships complete with B and C. |
| **The TUI becomes complex and slow** with long histories | Low | Medium | Virtualize the render (only visible), load the history in parts and separate `ui.mjs`. |

## 7. Decisions (taken)
1. **Enter queues and Ctrl + Enter sends now**, as in Claude Code.
2. **Alt+Enter is the alternate shortcut** for Ctrl + Enter, always active and visible in help.
3. **Claude can also send and interrupt** to subagents with `silka_send({now:true})`. It does so when it detects something was sent wrong, or when the user asks it ("what you sent to codex is wrong, revert it"). `delegar` documents when to do so.
4. **Live level A is left out.** Only what harnesses support today headless is used: interrupt and resume (B) and queue (C). Task 8 is dropped.

## 8. Out of scope
- Editing delivered messages.
- Branch conversations to try two different instructions from the same point.
- Chat with several agents at once (broadcast). It can be added later on the same queue.

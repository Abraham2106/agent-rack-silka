# Chat with agents and immediate sending (Ctrl+Enter)

Residue spec: only the taken decisions and queue invariants are kept. UI
narrative and the former fixed status header were removed in the historical
prune; implementation lives in `src/silka/ui/` and the hub queue.

## Decisions (taken)

1. **Enter queues; Ctrl+Enter sends now** (Alt+Enter is the always-visible
   alternate shortcut), as in Claude Code. Keys: Enter on a working agent
   queues (on idle it sends a new turn); Ctrl+Enter interrupts the current
   step and resumes the same conversation with the message.
2. Claude (the manager) can also send/interrupt subagents via
   `silka_send({now:true})` when something was sent wrong or the user asks;
   user insertions stay visible in shared state / `silka_notes`.
3. Live streaming injection (level A) is out. Only headless-supported levels
   are used: interrupt-and-resume (B) and queue-at-turn-end (C).

## Queue invariants

- Queued messages are delivered together at turn end, in order, with author;
  none lost, none delivered twice (per-session lock; hub dispatcher persists
  on disk and resumes after restart, TUI closed or not).
- "Send now" takes the most urgent message without skipping prior
  instructions; inserted text is marked as user priority over previous
  instructions.
- If the turn already ended, "send now" becomes a normal turn. Interruption
  stops only the agent's process tree and resumes the same conversation —
  never a fresh session (`steer` is an alias of `send --now`).
- History is written by the shim to `~/.config/silka/transcripts/<session>.jsonl`
  (outside the repo), so chat survives restarts; defaulting to queue (not
  interrupt) bounds the token cost of context reloads.
- Fallback: if an agent cannot resume, fall back to queueing with a warning;
  detect Ctrl+Enter limitations by keeping the Alt+Enter alternate active.

Out of scope: editing delivered messages, branching conversations, broadcast
chat to several agents at once.

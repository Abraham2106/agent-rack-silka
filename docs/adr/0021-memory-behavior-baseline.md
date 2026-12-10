# ADR-0021 (R04a): Separate optional learning from project memory data

> Formerly ADR-11 (ADR-11-memory-behavior-baseline.md).

Status: proposed. Characterization only; no switch, move, or migration here.

## Decision

Before making memory optional, protect tasks, verification, review, and notes:

- Task manager: opt-out stops learned advice, scoped-memory prompt injection,
  and learning from repeated failures; worktrees, routing, skills, and real
  verification keep behavior.
- Project state: explicit decisions share the ledger — opt-out must not hide
  or erase them, and notes (own storage) are not optional learning.
- Code Mode: keep the operation or return an honest disabled result; a
  mutation never reports success without writing.
- Skills: the pure scope selector exported by memory is shared code, not
  storage; move only that helper if a split is needed.

`.silka/decisions.jsonl` keeps old decisions and typed entries; making
learning opt-in migrates/deletes nothing, and writes stay under the single
existing lock — no second store.

Pointer: `test/memory-boundary.test.mjs`. The switch itself is ADR-0022.

# ADR-11 (R04a): Separate optional learning from project memory data

Status: proposed. Characterization only; no configuration switch, module move,
store migration or runtime behavior change in this cut.

## Decision

Before making memory optional, protect tasks, verification, review and notes.
Classify the dependencies rather than replacing every memory call with a no-op:

| Consumer | Responsibility | Proposed opt-out invariant |
| --- | --- | --- |
| Task manager | Seeds advice, adds scoped memory to prompts, records learning from repeated failures. | Stop those three optional effects; worktrees, routing, declared skills and real verification retain their behavior. |
| Project state | Displays and appends explicit decisions to the same ledger as learning. | Preserve state, notes and explicit decisions. Don't let an opt-out of automatic learning silently hide or erase decisions. |
| Code Mode | Explicit memory reads and mutations, alongside task and review commands. | Keep the operation or return an honest disabled result; a mutation never reports success without writing. Preserve review independently. |
| Skills | Uses the pure scope selector exported by memory. | Scope selection is shared code, not storage. If a split is needed, move only that helper; do not introduce a memory hook for it. |

`.silka/decisions.jsonl` stores both older decisions and typed memory entries
plus status markers. Making automated learning opt-in should not migrate or
delete that data. Project state reaches memory through its read path; notes
have their own session storage and are not part of optional learning. Keep the
single lock for writes to the existing shared ledger. Do not add a second store.

## Protocol
Run `node --test --import ./test/setup-env.mjs test/memory-boundary.test.mjs`.
Tests replace the exact ledger path in a temporary repo with a directory,
then restore the original bytes. This simulates unavailable storage, not a
supported off switch. Confirm:
- manager launch to a separate worktree without learned advice, with the scoped
  skill still in the actual outgoing payload; successful verification and
  review still work;
- unsuccessful verification remains unsuccessful even if its learning write
  cannot run;
- state and per-session notes work, explicit writes fail honestly, old
  decisions and pending/expired markers survive restoration.

The follow-up R04b will use the same fixture for a paired enabled/disabled
run with the ledger present: compare the outgoing prompt, assert no automatic
writes during opt-out, verify a real failure remains visible, then re-enable
and check identical stored history. Measure any proposed default change with
the same tasks and model before making it. No new prompt rules, no plugin
framework. Validate file transitions and worktree cleanup on Windows before
merging the runtime change.

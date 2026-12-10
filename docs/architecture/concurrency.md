# Concurrency: invariants and pointers

Several processes share state (hub, shims, bridges, sandbox, TUI, CLI). The
race inventory (C-01…C-08, D-01…D-13) was removed in the historical prune;
its fixes live in code and tests. Kept here: the invariants every change must
preserve.

## Invariants

| ID | Invariant |
|---|---|
| I-1 | At most one process in each critical section (one lock owner) |
| I-2 | Each queued message is delivered exactly once, or visibly undelivered |
| I-3 | The target branch only advances to commits that passed `verify` in that state |
| I-4 | No task is merged twice |
| I-5 | A worktree exists while its session lives |
| I-6 | Every task-state transition is made by the hub and recorded |
| I-7 | No read interprets "file absent during rename" as "empty state" |

## Pointer table (mechanism → code → test)

| Concern | Code | Test |
|---|---|---|
| File lock, stale takeover (C-01/C-03) | `src/silka/lock.mjs` `withFileLock` | `test/concurrency.test.mjs` T-CC-01/03 |
| Atomic write, Windows rename window (C-02/I-7) | `lock.mjs` `writeAtomic`, `readJsonRetry` | T-CC-02 |
| Durable receipt JSON | `lock.mjs` `writeDurableJson` (ADR-0025) | `test/persistent-runs.test.mjs` |
| Lost cache updates (C-04) | `withFileLock` around read-modify-write | T-CC-04 |
| Interrupt wrong process (C-05/C-06) | turn-id orders in `src/silka/tasks/` | T-CC-05/06 |
| External config writes (C-07) | atomic temp+rename | code review |
| Double hub startup (C-08) | port acts as mutex; queue fencing token | `test/hub-owner.test.mjs` |
| Merge crash / double merge (D-03–D-05, I-3/I-4) | merge queue journal + CAS `update-ref` (ADR-0006) | T-CC-07, `test/merge.test.mjs` |
| Approve/discard race (D-01/D-02, I-6) | hub single writer, monotonic `version`/`E_STALE` | T-CC-08 |
| Worktree/port lifetimes (D-06–D-08, I-5) | `src/silka/tasks/worktree.mjs`, recipe ports | T-CC-09, `test/worktree-guard.test.mjs` |
| Sandbox disconnect (D-09/D-10) | hub-side `wait`/`waitAll` (FR-CM-06) | `test/codemode.test.mjs` |
| Context/metrics atomicity (D-11/D-12) | hash-named immutable files; append-only JSONL (ADR-0007) | `test/context.test.mjs`, `test/metrics.test.mjs` |

Message delivery is exactly-once by `turnCount` marking (`delivering` dropped
if the turn advanced); the dispatcher skips busy sessions.

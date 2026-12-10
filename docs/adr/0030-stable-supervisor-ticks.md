# ADR-0030: Don't rewrite the task ledger when a tick changes nothing

> Formerly ADR-20 (ADR-20-stable-supervisor-ticks.md).

Read current values under the existing task lock. Persist real liveness
changes, blocking transitions, and worktree assignments; suppress identical
snapshots and the redundant disk-budget scan already done by scheduling.
Count active tasks once per schedule and adjust when a task becomes blocked.
(Measured at the time on Windows: stable ticks got several times cheaper and
stopped replacing the ledger; concurrent writers kept all locked updates.)

Pointer: `test/supervisor-stable-tick.test.mjs`.

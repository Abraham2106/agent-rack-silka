# ADR-20: Don't rewrite the task ledger when a tick changes nothing

Read current values under the existing task lock. Persist real liveness
changes, blocking transitions, and worktree assignments. Suppress identical
snapshots and the redundant disk-budget scan already done by scheduling.
Count active tasks once per schedule and adjust when a task becomes blocked.

Windows, real filesystem, fake Rack, same temporary repo (250 discarded
rows; one stable busy session in the active case). Five alternating paired
blocks of eight ticks after warm-up: idle median 227.0 to 41.9 ms, stable
busy 431.5 to 80.3 ms. The baseline replaced the ledger 8/16 times per
block; the candidate replaced it zero times. Worktree existence checks
in the busy case went from 16 to 8. Two independent concurrent writers
preserved all 300 locked updates alongside 40 supervisor ticks.

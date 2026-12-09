# Persistent Run reliability checkpoints

The development loop is run against disposable fixtures first, then a small live project. A checkpoint finishes only when its expected artifact and its evidence are both recorded. This document describes a pilot, not a constraint on routine agent work.

1. **Baseline.** A live OpenCode worker timed out, yet the transport reported a completed lifecycle. Two publishers, using different local state files, also posted the same opaque receipt marker. Both failures need independent regression tests.
2. **Candidate.** Surface Rack's numeric process exit code; preserve an unknown outcome when the running Rack process cannot provide it. Share one delivery claim per GitHub destination and marker across the two native publishing paths. An ambiguous POST can only be reconciled, never blindly repeated.
3. **Restart and acceptance.** Run the isolated hub E2E for a successful worker and an exit-7 fixture. Use two independent publishers with distinct local state files. Confirm one POST, the proper status and exact turn, and no changes to the main checkout.
4. **Live pilot.** Use one benign read-only task through OpenCode in a pinned worktree. Inspect its exact terminal receipt, the number of matching GitHub comments and whether the webhook reactivated the coordinator. Distinguish a successful task, a successful publication, and a wake; none proves the others.

Only watchers using the new shared claim directory coordinate with each other. Reconnect older watchers before claiming deduplication for a mixed installation.

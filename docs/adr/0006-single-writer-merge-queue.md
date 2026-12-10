# ADR-0006: Use a single merge writer and re-verify before merging

- Status: Accepted
- Date: 2026-11-21
- Related: ADR-0005, `docs/architecture/concurrency.md`

## Decision

The hub is the single writer of the merge queue: approval only enqueues, and
the hub processes one task at a time — rebase onto the current target, rerun
`verify`, fast-forward. Failure returns the task to its session with the full
error. Queue ownership uses an owner lock with a fencing token, so a second
hub holding a stale token cannot merge.

Rejected: parallel merges for disjoint files (misses semantic breakage;
speculative verification stays a future measured optimization) and GitHub's
merge queue (needs remote/CI, unlinked to agent sessions).

Pointer: `test/merge.test.mjs`, invariants I-3/I-4 in
`docs/architecture/concurrency.md`.

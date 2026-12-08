# ADR-0007: Status in JSON/JSONL files with atomic lock and writing, without database

- Status: Accepted (with pending corrections in H1)
- Date: 2026-11-21
- Related decisions: [concurrency.md](../architecture/concurrency.md)

## Context
The state (queue, notes, origins, tasks, histories, metrics) is written by several processes: hub, shims, bridge, TUI and CLI. A database (SQLite) would give transactions, but in Node requires a native module (or `node:sqlite`, experimental in Node 22) and complicates the installation.

## Decision
- The state is kept in files, with these rules:
  - **An exclusive lock per resource** (`withFileLock`) for every *read-modify-write*;
  - **atomic writes** (temporary file followed by rename);
  - **append-only JSONL** for histories and metrics.
- Unlocked readings must tolerate intermediate states (file absent during a rename in Windows).
- The [concurrency audit](../architecture/concurrency.md) found premature stale-lock takeover (C-01), a missing-file window on Windows (C-02), and unlocked writes (C-04, C-05). Fix these before starting F2–F4.

## Alternatives
- `node:sqlite`: real transactions and without dependencies. It is experimental in Node 22. It is reassessed when stable. It remains as a candidate to replace this ADR.
- `better-sqlite3`: mature, but requires a native module (ADR-0009).

## Consequences
- (+) Zero dependencies. The state is readable and hand-debugged.
- (−) The correction depends on the discipline of locks. It is required that any function that you write state pass through a single module (`store`) and that there is evidence of multiprocess concurrence.

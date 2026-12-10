# ADR-0007: Status in JSON/JSONL files with atomic lock and writing, without database

- Status: Accepted
- Date: 2026-11-21
- Related: `docs/architecture/concurrency.md`

## Decision

State lives in files: an exclusive lock per resource (`withFileLock`) for every
read-modify-write, atomic writes (temp file + rename), and append-only JSONL
for histories/metrics. Unlocked reads must tolerate intermediate states (file
absent during a Windows rename).

The H1 corrections C-01 (stale-lock claim), C-02 (rename without pre-delete),
C-04, and C-05 flagged by the concurrency audit have landed; the earlier
"pending corrections" status is resolved. See `src/silka/lock.mjs`.

Rejected for now: `node:sqlite` (experimental when decided; reassess when
stable) and `better-sqlite3` (native module, ADR-0009).

Pointer: `src/silka/lock.mjs`, `test/concurrency.test.mjs`.
All state writes go through the single store/lock module.

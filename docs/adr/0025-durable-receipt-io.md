# ADR-0025: One durable receipt writer and one read per JSON attempt

> Formerly ADR-15 (ADR-15-durable-receipt-io.md).

## Decision

Persistent Runs and the GitHub delivery watcher share one private JSON
replacement: exclusive temp file, mode 0600, fsync, rename, cleanup. Each
caller keeps its lock, error handling, state validation, and event identity.
Do not share the older writer that can fall back to a non-atomic copy. Read
JSON directly (no existence check before each read) while retaining retry
count, delay, parser, and missing/invalid fallback.

Measured at the time on Windows (warm reads only): about 2x faster median
read; not a workflow latency claim. Do not change polling delays, GitHub
policy, token scope, or evidence checks to manufacture a speedup.

Pointer: `src/silka/lock.mjs` (`writeDurableJson`, `readJsonRetry`),
`test/concurrency.test.mjs`, `test/persistent-runs.test.mjs`,
`test/project-completion.test.mjs`, `test/run-followup.test.mjs`.

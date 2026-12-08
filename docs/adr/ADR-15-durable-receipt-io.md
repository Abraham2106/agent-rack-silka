# ADR-15: One durable receipt writer and one read per JSON attempt

## Decision and spec

Persistent Runs and the GitHub delivery watcher use the same private JSON
replacement: exclusive temporary file, mode 0600, fsync, rename and cleanup.
Keep each caller's lock, error handling, state validation and event identity.
Do not share the older writer that can fall back to a non-atomic copy. Read
JSON directly instead of checking existence before each read; retain retry
count, delay, parser and fallback for missing or invalid data.

## Verification and performance protocol

Baseline: 0368b51b5b72075570480a9da060bea137f5a84a. Count nonblank tracked
JS/TS in src, shims, scripts, evals and tests separately so moving code or
deleting evaluation cannot manufacture a gain.

Run the concurrency, persistent-runs, project-completion, run-followup and
rack-boundary suites together, plus npm test, npm run evals:smoke and
node scripts/e2e-delegation.mjs. The synthetic E2E uses an authenticated,
isolated Rack with MCP clients, simulated agents and mocked GitHub. It
does not measure real provider latency or GitHub-to-Dot delivery.

For the JSON microbenchmark, use a small existing temp file, assert equal
outputs before timing, interleave baseline and candidate in alternating
order, discard one warm-up pair, then time 24 pairs of 300 reads per arm.
Windows p50: 0.423 to 0.205 ms/read; p95 of batch averages: 0.482 to 0.231
ms/read. This measures warm reads only, not startup or total workflow time.
Keep end-to-end latency separate: dispatch to acknowledged attempt;
terminal observation to comment publication; comment to verified Dot wake.
Do not change polling delays, GitHub policy, token scope, or evidence checks
to manufacture a speedup.

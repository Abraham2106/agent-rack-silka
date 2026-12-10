# Performance baseline 102cf07

- Generated: 2026-12-10T10:39:02.044Z
- Commit: 102cf07ab036ad8d173995469fa47de5d7206d45 (short 102cf07)
- Machine: win32 10.0.26300 (x64); CPU AMD Ryzen 5 7535HS with Radeon Graphics (12 logical); RAM 16,329,850,880 B (15573.36 MiB); Node v24.22.3
- Working tree at script start had unrelated dirty entries (this baseline still measures commit 102cf07): ` M .github/workflows/evals-smoke.yml`, ` M evals/lib/cases.mjs`, ` M evals/lib/runner.mjs`, ` M test/evals.test.mjs`, `?? test/evals-perf-compare.test.mjs`
- Reproduce: `node evals/perf/baseline.mjs` (script runtime this run: 31417.86 ms; sections resources=27329.04ms)
- Warmup discarded: hub 1 start, bridge 1 start, supervisor 25 ticks/condition, terminal 10 pairs, replay 10 pairs.
- Paired comparisons alternate order per pair. p95 is nearest-rank. Median is the table headline.

| Metric | Method (script section / pattern) | Median | p95 | n | Machine/commit |
|---|---|---|---|---|---|
| Hub startup to ready | hubStartup: spawn `silka hub` (temp env, ephemeral port), authenticated MCP probe ready via scripts/hub-ready.mjs (e2e-delegation.mjs pattern), poll 50 ms | N/D | N/D | 5 | 102cf07 |
| Bridge startup (initialize + listTools) | bridgeStartup: spawn `silka delegation-mcp` stdio, Client connect (initialize) + listTools, on a reused hub | N/D | N/D | 5 | 102cf07 |
| Supervisor tick idle | supervisor: superviseTasksOnce in-process, temp git repo, 1 DISCARDED row, fake rack listSessions=[] (test/supervisor-stable-tick.test.mjs style) | N/D | N/D | 0 | 102cf07 |
| Supervisor tick busy | supervisor: same, 1 WORKING row with fake running session + 1 DISCARDED row | N/D | N/D | 0 | 102cf07 |
| Terminal observation observeRuntime | terminal: createDelegation.observeRuntime, fake completed hub reply, claimed temp worktree (ADR-0027) | N/D | N/D | 0 | 102cf07 |
| Terminal observation full status | terminal: createDelegation.status incl. taskChanges diffSummary git subprocesses + evidence (ADR-0027 contrast) | N/D | N/D | 0 | 102cf07 |
| Confirmed replay fast (readSent) | replay: watchCompletion on valid sent state file, unlocked readSent, publisher/status forbidden (ADR-0031) | N/D | N/D | 0 | 102cf07 |
| Confirmed replay locked path | replay: watchCompletion on commentId=0 state file, validation fall-through to locked mutate/withFileLock (ADR-0031) | N/D | N/D | 0 | 102cf07 |
| Hub working set idle (15 s) | resources: PowerShell Get-Process WorkingSet64 summed wrapper+agent-rack, every 500 ms | 150,380,544 B (143.41 MiB) | 171,855,872 B (163.89 MiB) | 29 | 102cf07 |
| Hub working set under load | resources: PowerShell Get-Process WorkingSet64 summed wrapper+agent-rack, every 500 ms | 214,474,752 B (204.54 MiB) | 253,079,552 B (241.36 MiB) | 19 | 102cf07 |
| Hub CPU idle (% of one logical core) | resources: Get-Process CPU delta / wall over 15s idle window | 10.28% | N/D | 29 samples | 102cf07 |
| Hub CPU under load (% of one logical core) | resources: 1466 sequential authenticated listTools probes in 10s; Get-Process CPU delta / wall | 68.68% | N/D | 19 samples | 102cf07 |
| Install size node_modules | installSize: not measured | N/D | N/D | 0 | 102cf07 |
| Tracked repo size (checked out) | installSize: not measured | N/D | N/D | 0 | 102cf07 |
| Tokens per eval smoke case | evalsSmoke: skipped via --sections (requested: resources) | N/D | N/D | 0 | 102cf07 |

## Blockers / N-D
- None. Every metric above was measured by this run.

## Notes
- Hub startup is spawn of `silka hub` node process through authenticated SSE listTools success (wrapper + agent-rack child), poll 50 ms.
- Bridge startup ends at listTools; it does not call a delegation tool or force a hub connection (hub link is lazy).
- Supervisor fixtures use a fake rack `listSessions` only; no pending starts, repairs or auto-reviews are pending in either fixture.
- Replay locked path is the malformed-sent fall-through (test/project-completion.test.mjs pattern); both paths use the public watchCompletion entry with network forbidden.
- Resource load is sequential authenticated MCP probe load (connect + listTools + close) against the isolated hub, not an in-process supervisor tick generator; the hub supervisor ticks at its normal interval in both windows.
- Cleanup: temp dir removed=true; hub ports verified closed 1/1. Only processes spawned by this script were killed.


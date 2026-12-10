# Performance baseline 5026656

- Generated: 2026-12-10T17:10:26.742Z
- Commit: 502665667d88e1c6dd1c828b39be2c3c500bc997 (short 5026656)
- Machine: win32 10.0.26300 (x64); CPU AMD Ryzen 5 7535HS with Radeon Graphics (12 logical); RAM 16,329,850,880 B (15573.36 MiB); Node v24.22.3
- Reproduce: `node evals/perf/baseline.mjs` (script runtime this run: 126120.65 ms; sections hubStartup=31093.06ms, bridgeStartup=6101.84ms, resources=27941.22ms, supervisor=3266.46ms, terminal=48849.02ms, replay=607.29ms, installSize=3926.07ms, evalsSmoke=154.37ms)
- Warmup discarded: hub 1 start, bridge 1 start, supervisor 25 ticks/condition, terminal 10 pairs, replay 10 pairs.
- Paired comparisons alternate order per pair. p95 is nearest-rank. Median is the table headline.

| Metric | Method (script section / pattern) | Median | p95 | n | Machine/commit |
|---|---|---|---|---|---|
| Hub startup to ready | hubStartup: spawn `silka hub` (temp env, ephemeral port), authenticated MCP probe ready via scripts/hub-ready.mjs (e2e-delegation.mjs pattern), poll 50 ms | 2397.90 ms | 2546.31 ms | 5 | 5026656 |
| Bridge startup (initialize + listTools) | bridgeStartup: spawn `silka delegation-mcp` stdio, Client connect (initialize) + listTools, on a reused hub | 678.51 ms | 745.10 ms | 5 | 5026656 |
| Supervisor tick idle | supervisor: superviseTasksOnce in-process, temp git repo, 1 DISCARDED row, fake rack listSessions=[] (test/supervisor-stable-tick.test.mjs style) | 3.81 ms | 4.21 ms | 250 | 5026656 |
| Supervisor tick busy | supervisor: same, 1 WORKING row with fake running session + 1 DISCARDED row | 6.38 ms | 6.96 ms | 250 | 5026656 |
| Terminal observation observeRuntime | terminal: createDelegation.observeRuntime, fake completed hub reply, claimed temp worktree (ADR-0027) | 2.53 ms | 2.95 ms | 100 | 5026656 |
| Terminal observation full status | terminal: createDelegation.status incl. taskChanges diffSummary git subprocesses + evidence (ADR-0027 contrast) | 422.61 ms | 493.74 ms | 100 | 5026656 |
| Confirmed replay fast (readSent) | replay: watchCompletion on valid sent state file, unlocked readSent, publisher/status forbidden (ADR-0031) | 0.25 ms | 0.33 ms | 200 | 5026656 |
| Confirmed replay locked path | replay: watchCompletion on commentId=0 state file, validation fall-through to locked mutate/withFileLock (ADR-0031) | 2.36 ms | 2.70 ms | 200 | 5026656 |
| Hub working set idle (15 s) | resources: PowerShell Get-Process WorkingSet64 summed wrapper+agent-rack, every 500 ms | 154,562,560 B (147.40 MiB) | 155,807,744 B (148.59 MiB) | 29 | 5026656 |
| Hub working set under load | resources: PowerShell Get-Process WorkingSet64 summed wrapper+agent-rack, every 500 ms | 222,605,312 B (212.29 MiB) | 260,718,592 B (248.64 MiB) | 19 | 5026656 |
| Hub CPU idle (% of one logical core) | resources: Get-Process CPU delta / wall over 15s idle window | 6.2% | N/D | 29 samples | 5026656 |
| Hub CPU under load (% of one logical core) | resources: 1366 sequential authenticated listTools probes in 10s; Get-Process CPU delta / wall | 66.15% | N/D | 19 samples | 5026656 |
| Install size node_modules | installSize: recursive regular-file walk, symlinks not followed (0 symlinks) | 103,538,311 B (98.74 MiB) | N/D | 11275 files | 5026656 |
| Tracked repo size (checked out) | installSize: git ls-files sizes summed from working tree | 5,600,447 B (5.34 MiB) | N/D | 532 files (0 missing) | 5026656 |
| Tokens per eval smoke case | evalsSmoke: provider reported no usage for the fake smoke model (coste.tokens_entrada=sin dato); never estimated | N/D | N/D | 8 | 5026656 |

## Blockers / N-D
- tokensPerTask: provider reported no usage for the fake smoke model (coste.tokens_entrada=sin dato); never estimated

## Notes
- Hub startup is spawn of `silka hub` node process through authenticated SSE listTools success (wrapper + agent-rack child), poll 50 ms.
- Bridge startup ends at listTools; it does not call a delegation tool or force a hub connection (hub link is lazy).
- Supervisor fixtures use a fake rack `listSessions` only; no pending starts, repairs or auto-reviews are pending in either fixture.
- Replay locked path is the malformed-sent fall-through (test/project-completion.test.mjs pattern); both paths use the public watchCompletion entry with network forbidden.
- Resource load is sequential authenticated MCP probe load (connect + listTools + close) against the isolated hub, not an in-process supervisor tick generator; the hub supervisor ticks at its normal interval in both windows.
- Cleanup: temp dir removed=true; hub ports verified closed 7/7. Only processes spawned by this script were killed.


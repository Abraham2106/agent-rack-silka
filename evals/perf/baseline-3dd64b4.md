# Performance baseline 3dd64b4

- Generated: 2026-12-10T16:08:36.777Z
- Commit: 3dd64b4041d02af67b9f3478998811524fe9809a (short 3dd64b4)
- Machine: win32 10.0.26300 (x64); CPU AMD Ryzen 5 7535HS with Radeon Graphics (12 logical); RAM 16,329,850,880 B (15573.36 MiB); Node v24.22.3
- Reproduce: `node evals/perf/baseline.mjs` (script runtime this run: 111441.3 ms; sections hubStartup=17745.02ms, bridgeStartup=6143.64ms, resources=28383.65ms, supervisor=3209.04ms, terminal=48676.71ms, replay=649.72ms, installSize=2506.72ms, evalsSmoke=158.1ms)
- Warmup discarded: hub 1 start, bridge 1 start, supervisor 25 ticks/condition, terminal 10 pairs, replay 10 pairs.
- Paired comparisons alternate order per pair. p95 is nearest-rank. Median is the table headline.

| Metric | Method (script section / pattern) | Median | p95 | n | Machine/commit |
|---|---|---|---|---|---|
| Hub startup to ready | hubStartup: spawn `silka hub` (temp env, ephemeral port), authenticated MCP probe ready via scripts/hub-ready.mjs (e2e-delegation.mjs pattern), poll 50 ms | 2326.03 ms | 2376.95 ms | 5 | 3dd64b4 |
| Bridge startup (initialize + listTools) | bridgeStartup: spawn `silka delegation-mcp` stdio, Client connect (initialize) + listTools, on a reused hub | 707.05 ms | 730.53 ms | 5 | 3dd64b4 |
| Supervisor tick idle | supervisor: superviseTasksOnce in-process, temp git repo, 1 DISCARDED row, fake rack listSessions=[] (test/supervisor-stable-tick.test.mjs style) | 3.81 ms | 4.18 ms | 250 | 3dd64b4 |
| Supervisor tick busy | supervisor: same, 1 WORKING row with fake running session + 1 DISCARDED row | 6.37 ms | 6.95 ms | 250 | 3dd64b4 |
| Terminal observation observeRuntime | terminal: createDelegation.observeRuntime, fake completed hub reply, claimed temp worktree (ADR-0027) | 2.53 ms | 2.84 ms | 100 | 3dd64b4 |
| Terminal observation full status | terminal: createDelegation.status incl. taskChanges diffSummary git subprocesses + evidence (ADR-0027 contrast) | 422.35 ms | 493.48 ms | 100 | 3dd64b4 |
| Confirmed replay fast (readSent) | replay: watchCompletion on valid sent state file, unlocked readSent, publisher/status forbidden (ADR-0031) | 0.27 ms | 0.33 ms | 200 | 3dd64b4 |
| Confirmed replay locked path | replay: watchCompletion on commentId=0 state file, validation fall-through to locked mutate/withFileLock (ADR-0031) | 2.59 ms | 2.90 ms | 200 | 3dd64b4 |
| Hub working set idle (15 s) | resources: PowerShell Get-Process WorkingSet64 summed wrapper+agent-rack, every 500 ms | 163,700,736 B (156.12 MiB) | 168,816,640 B (161.00 MiB) | 29 | 3dd64b4 |
| Hub working set under load | resources: PowerShell Get-Process WorkingSet64 summed wrapper+agent-rack, every 500 ms | 220,901,376 B (210.67 MiB) | 267,010,048 B (254.64 MiB) | 19 | 3dd64b4 |
| Hub CPU idle (% of one logical core) | resources: Get-Process CPU delta / wall over 15s idle window | 9.54% | N/D | 29 samples | 3dd64b4 |
| Hub CPU under load (% of one logical core) | resources: 1387 sequential authenticated listTools probes in 10s; Get-Process CPU delta / wall | 66.29% | N/D | 19 samples | 3dd64b4 |
| Install size node_modules | installSize: recursive regular-file walk, symlinks not followed (0 symlinks) | 103,538,311 B (98.74 MiB) | N/D | 11275 files | 3dd64b4 |
| Tracked repo size (checked out) | installSize: git ls-files sizes summed from working tree | 5,468,239 B (5.21 MiB) | N/D | 525 files (0 missing) | 3dd64b4 |
| Tokens per eval smoke case | evalsSmoke: provider reported no usage for the fake smoke model (coste.tokens_entrada=sin dato); never estimated | N/D | N/D | 8 | 3dd64b4 |

## Blockers / N-D
- tokensPerTask: provider reported no usage for the fake smoke model (coste.tokens_entrada=sin dato); never estimated

## Notes
- Hub startup is spawn of `silka hub` node process through authenticated SSE listTools success (wrapper + agent-rack child), poll 50 ms.
- Bridge startup ends at listTools; it does not call a delegation tool or force a hub connection (hub link is lazy).
- Supervisor fixtures use a fake rack `listSessions` only; no pending starts, repairs or auto-reviews are pending in either fixture.
- Replay locked path is the malformed-sent fall-through (test/project-completion.test.mjs pattern); both paths use the public watchCompletion entry with network forbidden.
- Resource load is sequential authenticated MCP probe load (connect + listTools + close) against the isolated hub, not an in-process supervisor tick generator; the hub supervisor ticks at its normal interval in both windows.
- Cleanup: temp dir removed=true; hub ports verified closed 7/7. Only processes spawned by this script were killed.


# Performance baseline 8ce52a4

- Generated: 2026-12-10T09:05:41.527Z
- Commit: 8ce52a463ff4625869a4740c6ce2f79acc3b4ac5 (short 8ce52a4)
- Machine: win32 10.0.26300 (x64); CPU AMD Ryzen 5 7535HS with Radeon Graphics (12 logical); RAM 16,329,850,880 B (15573.36 MiB); Node v24.22.3
- Working tree at script start had unrelated dirty entries (this baseline still measures commit 8ce52a4): ` M src/silka/delegation-bridge.mjs`, ` M src/silka/delegation.mjs`, ` M src/silka/persistent-runs.mjs`, ` M src/silka/run-connector.mjs`, `?? test/send-reservation.test.mjs`
- Reproduce: `node evals/perf/baseline.mjs` (script runtime this run: 111617.14 ms; sections hubStartup=19173.33ms, bridgeStartup=6324.91ms, resources=27299.89ms, supervisor=3248.71ms, terminal=47791.78ms, replay=627.13ms, installSize=2852.16ms, evalsSmoke=159.14ms)
- Warmup discarded: hub 1 start, bridge 1 start, supervisor 25 ticks/condition, terminal 10 pairs, replay 10 pairs.
- Paired comparisons alternate order per pair. p95 is nearest-rank. Median is the table headline.

| Metric | Method (script section / pattern) | Median | p95 | n | Machine/commit |
|---|---|---|---|---|---|
| Hub startup to ready | hubStartup: spawn `silka hub` (temp env, ephemeral port), authenticated MCP probe ready via scripts/hub-ready.mjs (e2e-delegation.mjs pattern), poll 50 ms | 2424.83 ms | 2490.38 ms | 5 | 8ce52a4 |
| Bridge startup (initialize + listTools) | bridgeStartup: spawn `silka delegation-mcp` stdio, Client connect (initialize) + listTools, on a reused hub | 729.87 ms | 743.96 ms | 5 | 8ce52a4 |
| Supervisor tick idle | supervisor: superviseTasksOnce in-process, temp git repo, 1 DISCARDED row, fake rack listSessions=[] (test/supervisor-stable-tick.test.mjs style) | 3.77 ms | 4.25 ms | 250 | 8ce52a4 |
| Supervisor tick busy | supervisor: same, 1 WORKING row with fake running session + 1 DISCARDED row | 6.29 ms | 6.89 ms | 250 | 8ce52a4 |
| Terminal observation observeRuntime | terminal: createDelegation.observeRuntime, fake completed hub reply, claimed temp worktree (ADR-0027) | 2.62 ms | 3.18 ms | 100 | 8ce52a4 |
| Terminal observation full status | terminal: createDelegation.status incl. taskChanges diffSummary git subprocesses + evidence (ADR-0027 contrast) | 421.23 ms | 460.45 ms | 100 | 8ce52a4 |
| Confirmed replay fast (readSent) | replay: watchCompletion on valid sent state file, unlocked readSent, publisher/status forbidden (ADR-0031) | 0.26 ms | 0.32 ms | 200 | 8ce52a4 |
| Confirmed replay locked path | replay: watchCompletion on commentId=0 state file, validation fall-through to locked mutate/withFileLock (ADR-0031) | 2.45 ms | 2.91 ms | 200 | 8ce52a4 |
| Hub working set idle (15 s) | resources: PowerShell Get-Process WorkingSet64 summed wrapper+agent-rack, every 500 ms | 151,250,944 B (144.24 MiB) | 152,182,784 B (145.13 MiB) | 28 | 8ce52a4 |
| Hub working set under load | resources: PowerShell Get-Process WorkingSet64 summed wrapper+agent-rack, every 500 ms | 217,403,392 B (207.33 MiB) | 243,671,040 B (232.38 MiB) | 19 | 8ce52a4 |
| Hub CPU idle (% of one logical core) | resources: Get-Process CPU delta / wall over 15s idle window | 8.8% | N/D | 28 samples | 8ce52a4 |
| Hub CPU under load (% of one logical core) | resources: 1305 sequential authenticated listTools probes in 10s; Get-Process CPU delta / wall | 62.32% | N/D | 19 samples | 8ce52a4 |
| Install size node_modules | installSize: recursive regular-file walk, symlinks not followed (0 symlinks) | 103,538,311 B (98.74 MiB) | N/D | 11275 files | 8ce52a4 |
| Tracked repo size (checked out) | installSize: git ls-files sizes summed from working tree | 3,631,822 B (3.46 MiB) | N/D | 456 files (0 missing) | 8ce52a4 |
| Tokens per eval smoke case | evalsSmoke: provider reported no usage for the fake smoke model (coste.tokens_entrada=sin dato); never estimated | N/D | N/D | 8 | 8ce52a4 |

## Blockers / N-D
- tokensPerTask: provider reported no usage for the fake smoke model (coste.tokens_entrada=sin dato); never estimated

## Notes
- Hub startup is spawn of `silka hub` node process through authenticated SSE listTools success (wrapper + agent-rack child), poll 50 ms.
- Bridge startup ends at listTools; it does not call a delegation tool or force a hub connection (hub link is lazy).
- Supervisor fixtures use a fake rack `listSessions` only; no pending starts, repairs or auto-reviews are pending in either fixture.
- Replay locked path is the malformed-sent fall-through (test/project-completion.test.mjs pattern); both paths use the public watchCompletion entry with network forbidden.
- Resource load is sequential authenticated MCP probe load (connect + listTools + close) against the isolated hub, not an in-process supervisor tick generator; the hub supervisor ticks at its normal interval in both windows.
- Cleanup: temp dir removed=true; hub ports verified closed 7/7. Only processes spawned by this script were killed.


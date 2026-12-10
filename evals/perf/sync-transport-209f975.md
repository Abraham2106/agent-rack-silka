# Run-sync transport perf 209f975

- Generated: 2026-12-10T14:19:20.021Z
- Commit: 209f975286129bd540519f64ecaf9fb44193f2fc (short 209f975)
- Machine: win32 10.0.26300 (x64); CPU AMD Ryzen 5 7535HS with Radeon Graphics (12 logical); RAM 16329850880 B; Node v24.22.3
- Reproduce: `node evals/perf/sync-transport.mjs` (script runtime this run: 29386.79 ms; sections shape10=1385.03ms, shape100=3854.57ms, shape500=14189.86ms, failover=8782.93ms)
- Paired protocol: 5 warmup pairs discarded, 30 measured pairs per shape; arm order alternates per pair. Median is the headline; p95 nearest-rank.
- File arm: exportRun(source) -> pretty JSON packet file (JSON.stringify(packet, null, 2) + newline, CLI export format) -> read+parse -> importRun into fresh store.
- Network arm: fetchSyncPacket against in-process createSyncServer on 127.0.0.1 ephemeral port (server-side exportRun over loopback HTTP) -> importRun into fresh store.
- Failover arm: remoteFailover roundtrip vs local failoverRun on fresh epoch-0 fixture runs (real mutation, not alreadyWriter no-op); local import setup untimed.
- Generator: persistent-runs store: open() then repeating send/send/observe -- participant events via send(text) and runtime receipt events via observe() against a fake completed session (exitCode 0), test/run-sync.test.mjs shapes; counts/composition asserted from runSnapshot.
- Server startup: measured once per shape/section and reported separately below (excluded from per-op medians).
- Auth: random secret generated in-process (SILKA_SYNC_TOKEN env of this process only), never written to this report. Loopback 127.0.0.1 only.

| Shape | Arm | Median | p95 | n | Bytes | Ratio network/file (median) |
|---|---|---|---|---|---|---|
| ~10 events (actual 10; participant=7, runtime=3) | file (export+write+read+import) | 15 ms | 17.49 ms | 30 | file=7220 B | 1.0247 |
| ~10 events (actual 10; participant=7, runtime=3) | network (fetch+import) | 15.37 ms | 19.36 ms | 30 | wire=5598 B | 1.0247 |
| ~100 events (actual 100; participant=67, runtime=33) | file (export+write+read+import) | 36 ms | 39.11 ms | 30 | file=66424 B | 0.6783 |
| ~100 events (actual 100; participant=67, runtime=33) | network (fetch+import) | 24.42 ms | 29.61 ms | 30 | wire=50492 B | 0.6783 |
| ~500 events (actual 500; participant=334, runtime=166) | file (export+write+read+import) | 72.73 ms | 89.23 ms | 30 | file=329849 B | 0.8186 |
| ~500 events (actual 500; participant=334, runtime=166) | network (fetch+import) | 59.54 ms | 70.02 ms | 30 | wire=250392 B | 0.8186 |

Verdicts (direction called only when median delta is >1 ms AND >10%; otherwise within noise):

- shape ~10 events: within noise (network median 15.37 ms vs file/local median 15 ms; delta 0.37 ms (2.47%) is inside the >1 ms and >10% calling band); server is in-process on loopback (same host/process, no cross-process or cross-host hop), so this does not generalize to a remote or separate-process transport.
- shape ~100 events: network faster (network median 24.42 ms vs file/local median 36 ms; delta -11.58 ms, -32.17%); the win can only reflect the in-process loopback server on this host -- server is in-process on loopback (same host/process, no cross-process or cross-host hop), so this does not generalize to a remote or separate-process transport.
- shape ~500 events: network faster (network median 59.54 ms vs file/local median 72.73 ms; delta -13.19 ms, -18.14%); the win can only reflect the in-process loopback server on this host -- server is in-process on loopback (same host/process, no cross-process or cross-host hop), so this does not generalize to a remote or separate-process transport.

| Failover arm | Median | p95 | n | Bytes on wire | Ratio remote/local (median) |
|---|---|---|---|---|---|
| local failoverRun (10-event fixture) | 11.09 ms | 19.05 ms | 30 | n/a (in-process call) | 1.1921 |
| remote remoteFailover roundtrip | 13.22 ms | 14.74 ms | 30 | request+response=326 B | 1.1921 |

- failover: network slower (network median 13.22 ms vs file/local median 11.09 ms; delta +2.13 ms, +19.21%); server is in-process on loopback (same host/process, no cross-process or cross-host hop), so this does not generalize to a remote or separate-process transport.

## Server startup (once per shape/section, excluded from medians)

- shape ~10 events: 19.6 ms (n=1 listen; generation 200.45 ms reported separately, untimed)
- shape ~100 events: 3.45 ms (n=1 listen; generation 1680.56 ms reported separately, untimed)
- shape ~500 events: 1.74 ms (n=1 listen; generation 9494.77 ms reported separately, untimed)
- failover section: 2.23 ms (n=1 listen; fixture generation 7121.41 ms untimed)

## Blockers / N-D
- None.

## Notes
- Server is in-process on loopback (same host/process, no cross-process or cross-host hop), so this does not generalize to a remote or separate-process transport; a network-faster median here reflects the in-process setup only.
- File bytes are the pretty-printed CLI packet file; wire bytes are the actual loopback HTTP export-response body (envelope included), each probed once per shape outside the timed pairs.
- Import into a fresh store is included in both packet arms; store construction and fixture generation are untimed setup, identical in kind across arms.
- Cleanup: temp root removed=true; servers closed 4/4; ephemeral ports verified closed 4/4 (in-process loopback, closed via server close()).
- evals/perf/compare.mjs intentionally not wired: it ingests only baseline.mjs reports (results.* sections) against baseline-8ce52a4, which predates the sync transport and has no syncTransport section; a metric def alone would therefore be permanent SKIP, not REPORT, and real ingestion needs a new CLI input plus a baseline sync artifact (restructuring, not a trivial def). Existing thresholds unchanged.


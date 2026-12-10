# Run-sync transport perf 3dd64b4

- Generated: 2026-12-10T16:06:24.031Z
- Commit: 3dd64b4041d02af67b9f3478998811524fe9809a (short 3dd64b4)
- Machine: win32 10.0.26300 (x64); CPU AMD Ryzen 5 7535HS with Radeon Graphics (12 logical); RAM 16329850880 B; Node v24.22.3
- Reproduce: `node evals/perf/sync-transport.mjs` (script runtime this run: 54252.81 ms; sections shape10=1821.81ms, shape100=4864.92ms, shape500=16654.3ms, failover=29388.13ms)
- Paired protocol: 5 warmup pairs discarded, 30 measured pairs per shape; arm order rotates per pair over [file, network, https]. Median is the headline; p95 nearest-rank.
- File arm: exportRun(source) -> pretty JSON packet file (JSON.stringify(packet, null, 2) + newline, CLI export format) -> read+parse -> importRun into fresh store.
- Network arm: fetchSyncPacket against in-process createSyncServer on 127.0.0.1 ephemeral port (server-side exportRun over loopback HTTP) -> importRun into fresh store.
- HTTPS arm: fetchSyncPacket against in-process createSyncServer({tls:{key,cert}}) on 127.0.0.1 ephemeral port (server-side exportRun over loopback HTTPS) with client tls {ca: <generated cert PEM, in-memory>} (node:https transport path in run-sync-server.mjs) -> importRun into fresh store.
- TLS cert generation: openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=localhost -addext subjectAltName=IP:127.0.0.1,DNS:localhost into tempRoot/tls (once per run; key/cert read into memory, files removed with the temp root at cleanup); opensslVersion=OpenSSL 3.4.0 22 Oct 2024 (Library: OpenSSL 3.4.0 22 Oct 2024); generationMs=241.81; server tls={key,cert} from the generated PEM buffers, client tls={ca} from the generated cert buffer in-memory; token env-only inside the bench process (SILKA_SYNC_TOKEN of this process); key/cert material never written to artifacts; blocker=none.
- Failover arm: remoteFailover roundtrip (loopback HTTP) vs local failoverRun vs remoteFailover over loopback HTTPS (tls {ca}), each on distinct fresh epoch-0 fixture runs per pair (real mutation, not alreadyWriter no-op); local import setup untimed.
- Generator: persistent-runs store: open() then repeating send/send/observe -- participant events via send(text) and runtime receipt events via observe() against a fake completed session (exitCode 0), test/run-sync.test.mjs shapes; counts/composition asserted from runSnapshot.
- Server startup: measured once per shape/section and reported separately below (excluded from per-op medians).
- Auth: random secret generated in-process (SILKA_SYNC_TOKEN env of this process only), never written to this report. Loopback 127.0.0.1 only.

| Shape | Arm | Median | p95 | n | Bytes | Ratio network/file (median) | Ratio https/file (median) | Ratio https/http (median) |
|---|---|---|---|---|---|---|---|---|
| ~10 events (actual 10; participant=7, runtime=3) | file (export+write+read+import) | 13.3 ms | 15.72 ms | 30 | file=7220 B | 1.0053 | — | — |
| ~10 events (actual 10; participant=7, runtime=3) | network (fetch+import) | 13.37 ms | 15.64 ms | 30 | wire=5598 B | 1.0053 | — | — |
| ~10 events (actual 10; participant=7, runtime=3) | https (fetch over TLS+import) | 12.61 ms | 14.24 ms | 30 | wire=5598 B | — | 0.9481 | 0.9432 |
| ~100 events (actual 100; participant=67, runtime=33) | file (export+write+read+import) | 35.12 ms | 38.93 ms | 30 | file=66424 B | 0.6999 | — | — |
| ~100 events (actual 100; participant=67, runtime=33) | network (fetch+import) | 24.58 ms | 29.93 ms | 30 | wire=50492 B | 0.6999 | — | — |
| ~100 events (actual 100; participant=67, runtime=33) | https (fetch over TLS+import) | 23.21 ms | 25.6 ms | 30 | wire=50492 B | — | 0.6609 | 0.9443 |
| ~500 events (actual 500; participant=334, runtime=166) | file (export+write+read+import) | 71.02 ms | 122.98 ms | 30 | file=329849 B | 0.8572 | — | — |
| ~500 events (actual 500; participant=334, runtime=166) | network (fetch+import) | 60.88 ms | 114.27 ms | 30 | wire=250392 B | 0.8572 | — | — |
| ~500 events (actual 500; participant=334, runtime=166) | https (fetch over TLS+import) | 62.68 ms | 83.68 ms | 30 | wire=250392 B | — | 0.8826 | 1.0296 |

Verdicts (direction called only when median delta is >1 ms AND >10%; otherwise within noise):

- shape ~10 events: within noise (network median 13.37 ms vs file/local median 13.3 ms; delta 0.07 ms (0.53%) is inside the >1 ms and >10% calling band); server is in-process on loopback (same host/process, no cross-process or cross-host hop), so this does not generalize to a remote or separate-process transport.
- shape ~10 events https vs file: within noise (https median 12.61 ms vs file median 13.3 ms; delta -0.69 ms (-5.19%) is inside the >1 ms and >10% calling band); server is in-process on loopback (same host/process, no cross-process or cross-host hop), so this does not generalize to a remote or separate-process transport.
- shape ~10 events https vs http: within noise (https median 12.61 ms vs loopback HTTP median 13.37 ms; delta -0.76 ms (-5.68%) is inside the >1 ms and >10% calling band); server is in-process on loopback (same host/process, no cross-process or cross-host hop), so this does not generalize to a remote or separate-process transport.
- shape ~100 events: network faster (network median 24.58 ms vs file/local median 35.12 ms; delta -10.54 ms, -30.01%); the win can only reflect the in-process loopback server on this host -- server is in-process on loopback (same host/process, no cross-process or cross-host hop), so this does not generalize to a remote or separate-process transport.
- shape ~100 events https vs file: https faster (https median 23.21 ms vs file median 35.12 ms; delta -11.91 ms, -33.91%); the win can only reflect the in-process loopback server on this host -- server is in-process on loopback (same host/process, no cross-process or cross-host hop), so this does not generalize to a remote or separate-process transport.
- shape ~100 events https vs http: within noise (https median 23.21 ms vs loopback HTTP median 24.58 ms; delta -1.37 ms (-5.57%) is inside the >1 ms and >10% calling band); server is in-process on loopback (same host/process, no cross-process or cross-host hop), so this does not generalize to a remote or separate-process transport.
- shape ~500 events: network faster (network median 60.88 ms vs file/local median 71.02 ms; delta -10.14 ms, -14.28%); the win can only reflect the in-process loopback server on this host -- server is in-process on loopback (same host/process, no cross-process or cross-host hop), so this does not generalize to a remote or separate-process transport.
- shape ~500 events https vs file: https faster (https median 62.68 ms vs file median 71.02 ms; delta -8.34 ms, -11.74%); the win can only reflect the in-process loopback server on this host -- server is in-process on loopback (same host/process, no cross-process or cross-host hop), so this does not generalize to a remote or separate-process transport.
- shape ~500 events https vs http: within noise (https median 62.68 ms vs loopback HTTP median 60.88 ms; delta 1.8 ms (2.96%) is inside the >1 ms and >10% calling band); server is in-process on loopback (same host/process, no cross-process or cross-host hop), so this does not generalize to a remote or separate-process transport.

| Failover arm | Median | p95 | n | Bytes on wire | Ratio remote/local (median) | Ratio https/local (median) | Ratio https/http (median) |
|---|---|---|---|---|---|---|---|
| local failoverRun (10-event fixture) | 8.08 ms | 17.08 ms | 30 | n/a (in-process call) | 2.7364 | — | — |
| remote remoteFailover roundtrip (HTTP) | 22.11 ms | 24.8 ms | 30 | request+response=326 B | 2.7364 | — | — |
| remote remoteFailover roundtrip (HTTPS) | 24.07 ms | 27.95 ms | 30 | request+response=326 B | — | 2.979 | 1.0886 |

- failover: network slower (network median 22.11 ms vs file/local median 8.08 ms; delta +14.03 ms, +173.64%); server is in-process on loopback (same host/process, no cross-process or cross-host hop), so this does not generalize to a remote or separate-process transport.
- failover https vs local: https slower (https median 24.07 ms vs file/local median 8.08 ms; delta +15.99 ms, +197.9%); server is in-process on loopback (same host/process, no cross-process or cross-host hop), so this does not generalize to a remote or separate-process transport.
- failover https vs http: within noise (https median 24.07 ms vs loopback HTTP median 22.11 ms; delta 1.96 ms (8.86%) is inside the >1 ms and >10% calling band); server is in-process on loopback (same host/process, no cross-process or cross-host hop), so this does not generalize to a remote or separate-process transport.

## Server startup (once per shape/section, excluded from medians)

- shape ~10 events: HTTP 22.75 ms (n=1 listen), HTTPS 2.7 ms (n=1 listen; generation 155.54 ms reported separately, untimed)
- shape ~100 events: HTTP 1.89 ms (n=1 listen), HTTPS 1.71 ms (n=1 listen; generation 1706.7 ms reported separately, untimed)
- shape ~500 events: HTTP 2.17 ms (n=1 listen), HTTPS 1.85 ms (n=1 listen; generation 9399.98 ms reported separately, untimed)
- failover section: HTTP 2.04 ms (n=1 listen), HTTPS 2.07 ms (n=1 listen; fixture generation 26221.16 ms untimed)
- TLS cert generation (once per run, untimed setup): openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=localhost -addext subjectAltName=IP:127.0.0.1,DNS:localhost into tempRoot/tls (once per run; key/cert read into memory, files removed with the temp root at cleanup); opensslVersion=OpenSSL 3.4.0 22 Oct 2024 (Library: OpenSSL 3.4.0 22 Oct 2024); generationMs=241.81; server tls={key,cert} from the generated PEM buffers, client tls={ca} from the generated cert buffer in-memory; token env-only inside the bench process (SILKA_SYNC_TOKEN of this process); key/cert material never written to artifacts; blocker=none.

## Blockers / N-D
- None.

## Notes
- Server is in-process on loopback (same host/process, no cross-process or cross-host hop), so this does not generalize to a remote or separate-process transport; a network-faster median here reflects the in-process setup only.
- File bytes are the pretty-printed CLI packet file; wire bytes are the actual loopback HTTP export-response body (envelope included), each probed once per shape outside the timed pairs.
- HTTPS wire bytes are the actual loopback HTTPS export-response body (envelope included), probed once per shape via node:https with the in-memory ca outside the timed pairs; the JSON payload is the same compact wire format as the HTTP arm (encryption is transport-level, payload bytes are measured separately per transport).
- HTTPS cert: self-signed cert generated once per run into temp via openssl (see TLS cert generation above; openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=localhost -addext subjectAltName=IP:127.0.0.1,DNS:localhost into tempRoot/tls (once per run); key/cert PEM material is never written to this report or the JSON artifact, the client ca is supplied in-memory, and the token stays env-only inside the bench process. No LAN/WAN figure is measured: both network arms are in-process loopback on 127.0.0.1.
- Import into a fresh store is included in all packet arms; store construction and fixture generation are untimed setup, identical in kind across arms.
- The HTTPS client path (httpsSyncRequest in run-sync-server.mjs) opens a new TLS connection per request (no keep-alive agent is configured there), so HTTPS medians include one loopback TLS handshake per timed op -- that is the shipped helper behavior, measured as-is; the HTTP arm uses global fetch.
- Cleanup: temp root removed=true; servers closed 8/8; ephemeral ports verified closed 8/8 (in-process loopback, closed via server close()).
- evals/perf/compare.mjs intentionally not wired: it ingests only baseline.mjs reports (results.* sections) against baseline-8ce52a4, which predates the sync transport and has no syncTransport section; a metric def alone would therefore be permanent SKIP, not REPORT, and real ingestion needs a new CLI input plus a baseline sync artifact (restructuring, not a trivial def). Existing thresholds unchanged.


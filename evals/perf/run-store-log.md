# Run-store commit latency: file backend vs log backend

Method: fresh 500-event corpus per arm/run via public API (250 send + 250 observe-terminal), 5 warmup sends discarded, 25 timed sends per backend per run, order rotated per pair; bytes from file sizes (file=runs.json size per commit, log=runs.log growth per commit). Platform win32, Node v24.22.3.
Corpus: 500 events at generation (250 participant sends + 250 terminal observes), 5 warmup sends per arm before timing.

| Run | Events at timing start → end | File latency ms median (spread, p95) | Log latency ms median (spread, p95) | File bytes/commit median | Log bytes/commit median | Generation ms file/log |
|---|---|---|---|---|---|---|
| 1 | 505 → 530 | 13.63 (spread 11.94, p95 21.01, min 9.7, max 21.64, n=25) | 40.52 (spread 22.75, p95 49.01, min 26.32, max 49.06, n=25) | 376185 | 492 | 9336.86/16617.8 |
| 2 | 505 → 530 | 15.14 (spread 15.11, p95 22.13, min 9.37, max 24.47, n=25) | 40.36 (spread 18.04, p95 49.46, min 31.51, max 49.55, n=25) | 376185 | 492 | 9731.78/18322.38 |

Run 1: log appends 492 B/commit vs file rewriting 376185 B/commit (ratio 0.001); final file sizes runs.json 379725 B, runs.log 495911 B, runs.snapshot.json 0 B.
Run 2: log appends 492 B/commit vs file rewriting 376185 B/commit (ratio 0.001); final file sizes runs.json 379725 B, runs.log 495911 B, runs.snapshot.json 0 B.

Latency includes the full load-under-lock per transaction (JSON parse for file, log replay for log). The log arm therefore does not get faster reads for free at this corpus size; what it removes is the whole-state rewrite (and its torn-write window) per commit, replaced by one append + fsync with a truncatable torn tail. Bytes/commit for the log arm would be the full state size if snapshot records were chosen for every commit; small commits against a large state ship delta records instead.

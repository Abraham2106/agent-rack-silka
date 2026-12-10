# Run-store commit latency: file backend vs log backend

Method: fresh 500-event corpus per arm/run via public API (250 send + 250 observe-terminal), 5 warmup sends discarded, 25 timed sends per backend per run, order rotated per pair; bytes from file sizes (file=runs.json size per commit, log=runs.log growth per commit). Platform win32, Node v24.22.3.
Corpus: 500 events at generation (250 participant sends + 250 terminal observes), 5 warmup sends per arm before timing.

| Run | Events at timing start → end | File latency ms median (spread, p95) | Log latency ms median (spread, p95) | File bytes/commit median | Log bytes/commit median | Generation ms file/log |
|---|---|---|---|---|---|---|
| 1 | 505 → 530 | 25.31 (spread 166.48, p95 113.92, min 15.07, max 181.55, n=25) | 32.75 (spread 169.31, p95 162.16, min 19.35, max 188.66, n=25) | 376185 | 492 | 29218.82/22579.87 |
| 2 | 505 → 530 | 74.06 (spread 245.69, p95 226.65, min 24.63, max 270.33, n=25) | 88.51 (spread 250.22, p95 273.61, min 29.11, max 279.33, n=25) | 376185 | 492 | 21330.36/22159.25 |

Run 1: log appends 492 B/commit vs file rewriting 376185 B/commit (ratio 0.001); final file sizes runs.json 379725 B, runs.log 495911 B, runs.snapshot.json 0 B.
Run 2: log appends 492 B/commit vs file rewriting 376185 B/commit (ratio 0.001); final file sizes runs.json 379725 B, runs.log 495911 B, runs.snapshot.json 0 B.

Latency includes the full load-under-lock per transaction (JSON parse for file, log replay for log). The log arm therefore does not get faster reads for free at this corpus size; what it removes is the whole-state rewrite (and its torn-write window) per commit, replaced by one append + fsync with a truncatable torn tail. Bytes/commit for the log arm would be the full state size if snapshot records were chosen for every commit; small commits against a large state ship delta records instead.

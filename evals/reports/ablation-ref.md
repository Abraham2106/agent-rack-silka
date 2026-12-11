# Worker-guidance ablation run (real)

- model: `opencode/hy4-flash-free`
- seed: 42 · timeoutMs: 900000 · runsPerArm: 2
- arms: M, G · tasks: ref-01, ref-02, ref-03, ref-04

## Rows (one per run)

| arm | task | run | success | tokensReported | wallMs | costUsd | failureReason |
| --- | --- | --- | --- | --- | --- | --- | --- |
| M | ref-01 | 1 | false | null | 903630.75 | null | timeout after 900000 ms |
| G | ref-01 | 1 | false | null | 69572.89 | null | model exited with code 1 |
| G | ref-01 | 2 | true | 209654 | 66702.95 | 0 | null |
| M | ref-01 | 2 | true | 142030 | 46238.6 | 0 | null |
| M | ref-02 | 1 | true | 337858 | 80302.85 | 0 | null |
| G | ref-02 | 1 | true | 1433414 | 382913.82 | 0 | null |
| M | ref-02 | 2 | true | 162810 | 42489.98 | 0 | null |
| G | ref-02 | 2 | true | 262963 | 63207.54 | 0 | null |
| G | ref-03 | 1 | true | 190469 | 46452.62 | 0 | null |
| M | ref-03 | 1 | true | 164683 | 38790.39 | 0 | null |
| M | ref-03 | 2 | true | 228023 | 51307.84 | 0 | null |
| G | ref-03 | 2 | true | 191000 | 50275.76 | 0 | null |
| G | ref-04 | 1 | true | 454807 | 137602.25 | 0 | null |
| M | ref-04 | 1 | true | 100957 | 29858.67 | 0 | null |
| M | ref-04 | 2 | true | 101772 | 33728.62 | 0 | null |
| G | ref-04 | 2 | true | 167587 | 44834.43 | 0 | null |

## Pre-registered aggregates

| arm | runs | successes | proportion | Wilson 95% | medianTokensReported (n) | medianWallMs | costUsdSumReported (n, coverage) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| M | 8 | 7 | 0.875 | [0.5291, 0.9776] | 162810 (7) | 44364.29 | 0 (7, 0.875) |
| G | 8 | 7 | 0.875 | [0.5291, 0.9776] | 209654 (7) | 64955.244999999995 | 0 (7, 0.875) |

## Paired (G - M)

- pairs: 8 · G wins: 0 · M wins: 0 · ties: 8 · net verified (G-M): 0
- cluster-bootstrap 95% for mean paired diff: [0.0000, 0.0000] (seed 42, 10000 resamples, cluster=task)


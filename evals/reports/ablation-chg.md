# Worker-guidance ablation run (real)

- model: `opencode/hy4-flash-free`
- seed: 42 · timeoutMs: 900000 · runsPerArm: 2
- arms: M, G · tasks: chg-01, chg-02, chg-03, chg-04

## Rows (one per run)

| arm | task | run | success | tokensReported | wallMs | costUsd | failureReason |
| --- | --- | --- | --- | --- | --- | --- | --- |
| M | chg-01 | 1 | true | 141559 | 36531.59 | 0 | null |
| G | chg-01 | 1 | true | 326709 | 95335.94 | 0 | null |
| G | chg-01 | 2 | true | 210257 | 54960.58 | 0 | null |
| M | chg-01 | 2 | true | 101264 | 40256.18 | 0 | null |
| M | chg-02 | 1 | true | 182273 | 182704.05 | 0 | null |
| G | chg-02 | 1 | true | 149408 | 43653.01 | 0 | null |
| M | chg-02 | 2 | true | 191602 | 50832.93 | 0 | null |
| G | chg-02 | 2 | true | 389647 | 137053.16 | 0 | null |
| G | chg-03 | 1 | true | 165492 | 44380.78 | 0 | null |
| M | chg-03 | 1 | false | 58488 | 902795.49 | 0 | timeout after 900000 ms |
| M | chg-03 | 2 | false | null | 902195.87 | null | timeout after 900000 ms |
| G | chg-03 | 2 | false | null | 903147.23 | null | timeout after 900000 ms |
| G | chg-04 | 1 | false | null | 903068.83 | null | timeout after 900000 ms |
| M | chg-04 | 1 | false | null | 905012.27 | null | timeout after 900000 ms |
| M | chg-04 | 2 | false | null | 907245.3 | null | timeout after 900000 ms |
| G | chg-04 | 2 | false | null | 902490.04 | null | timeout after 900000 ms |

## Pre-registered aggregates

| arm | runs | successes | proportion | Wilson 95% | medianTokensReported (n) | medianWallMs | costUsdSumReported (n, coverage) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| M | 8 | 4 | 0.5 | [0.2152, 0.7848] | 141559 (5) | 542449.96 | 0 (5, 0.625) |
| G | 8 | 5 | 0.625 | [0.3057, 0.8632] | 210257 (5) | 116194.55 | 0 (5, 0.625) |

## Paired (G - M)

- pairs: 8 · G wins: 1 · M wins: 0 · ties: 7 · net verified (G-M): 1
- cluster-bootstrap 95% for mean paired diff: [0.0000, 0.3750] (seed 42, 10000 resamples, cluster=task)


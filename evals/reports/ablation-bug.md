# Worker-guidance ablation run (real)

- model: `opencode/hy4-flash-free`
- seed: 42 · timeoutMs: 900000 · runsPerArm: 2
- arms: M, G · tasks: bug-01, bug-02, bug-03, bug-04

## Rows (one per run)

| arm | task | run | success | tokensReported | wallMs | costUsd | failureReason |
| --- | --- | --- | --- | --- | --- | --- | --- |
| M | bug-01 | 1 | true | 119308 | 31193.85 | 0 | null |
| G | bug-01 | 1 | true | 213114 | 49289.65 | 0 | null |
| G | bug-01 | 2 | true | 141537 | 36000.39 | 0 | null |
| M | bug-01 | 2 | true | 153372 | 38385.84 | 0 | null |
| M | bug-02 | 1 | true | 140616 | 35819.85 | 0 | null |
| G | bug-02 | 1 | true | 102911 | 32501.73 | 0 | null |
| M | bug-02 | 2 | true | 159065 | 37162.36 | 0 | null |
| G | bug-02 | 2 | true | 173804 | 51952.67 | 0 | null |
| G | bug-03 | 1 | true | 237304 | 174260.3 | 0 | null |
| M | bug-03 | 1 | true | 165625 | 41926.22 | 0 | null |
| M | bug-03 | 2 | true | 168305 | 44270.16 | 0 | null |
| G | bug-03 | 2 | true | 161579 | 165237.31 | 0 | null |
| G | bug-04 | 1 | true | 246039 | 67057.23 | 0 | null |
| M | bug-04 | 1 | true | 171082 | 47281.47 | 0 | null |
| M | bug-04 | 2 | true | 166482 | 43705.17 | 0 | null |
| G | bug-04 | 2 | true | 350222 | 107763.03 | 0 | null |

## Pre-registered aggregates

| arm | runs | successes | proportion | Wilson 95% | medianTokensReported (n) | medianWallMs | costUsdSumReported (n, coverage) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| M | 8 | 8 | 1 | [0.6756, 1.0000] | 162345 (8) | 40156.03 | 0 (8, 1) |
| G | 8 | 8 | 1 | [0.6756, 1.0000] | 193459 (8) | 59504.95 | 0 (8, 1) |

## Paired (G - M)

- pairs: 8 · G wins: 0 · M wins: 0 · ties: 8 · net verified (G-M): 0
- cluster-bootstrap 95% for mean paired diff: [0.0000, 0.0000] (seed 42, 10000 resamples, cluster=task)


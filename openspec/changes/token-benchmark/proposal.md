# Proposal

## Why

"Token minimising" is the central promise of Silka, but today the savings are only estimated (~ 91% on
tool definitions, by caracteres/4) and the v1 goal (NFR-TOK-01, ≥ 70% less tokens input from
manager) was never measured with real work. Without a measured number, the claim cannot be sustained or used to
decidir.

## What Changes

- A reproducible benchmark that runs the same N tasks on two paths: the manager working solo and the
  manager delegating with Silka (Code Mode), and compare tokens, cost and quality.
- The tokens come out of what the provider reports (real API usage), never from an estimate; if a path does not
  It reports use, the result says so and no savings are calculated.
- The quality is measured with the same yardstick on both paths: first-pass verify, repairs, merge breakage and
  out-of-scope files.
- A Markdown report with the comparative table, savings and their limits, saved in `docs/benchmarks/`.

**Out of scope: ** compare with other tools (gentile-ai, Driver); optimize savings (this only
is measured). Measuring tokens used internally by delegated agents is out of scope.

## Capabilities

### New Capabilities

- `token-benchmark`: a reproducible measurement of the manager's tokens savings and quality, delegating with Silka
  frente a trabajar solo.

### Modified Capabilities

(ninguna)

## Impact

- Nuevo `scripts/benchmark/` y `docs/benchmarks/`.
- Use `src/silka/metrics/` (source of each figure) and the provider's token-usage record.
- Consumes real quota: each run runs the tasks twice.

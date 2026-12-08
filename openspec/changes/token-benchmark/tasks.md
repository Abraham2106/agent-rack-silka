# Tasks

## 1. Task force

- [x] 1.1 Define 3-5 real and bound tasks in `scripts/benchmark/tasks.json` (range, deliverable, verify) and verify that each has executable check
- [x] 1.2 Documenting in `docs/benchmarks/README.md` how they were chosen and how they run, and verifying that the documented command starts

## 2. Measurement

- [x] 2.1 Capture the manager's token usage as reported by the provider on both paths and verify with a test that a run with missing data stays 'sin dato' (TB-02)
- [x] 2.2 Record quality per task (first-pass verify, repairs, merge breakage, out-of-scope files) from `src/silka/metrics/` and verify with a test that the two paths use the same fields (TB-03)

## 3. Corrida e informe

- [x] 3.1 `scripts/benchmark/run.mjs` script that runs the two paths from the same commit and verify that it records it in the report (TB-01)
- [x] 3.2 Generar el informe en `docs/benchmarks/<fecha>.md` with the table, the target of 70% (cumple/no compliance) and limits, and verify with a fixed data test (TB-04, TB-05)
- [x] 3.3 Run the real benchmark once and commit the report; verify that the percentage comes from the provider's data (OpenCode run with opencode/hy4-flash-free; the quality of that run is not valid, see docs/benchmarks/2026-11-22.md)

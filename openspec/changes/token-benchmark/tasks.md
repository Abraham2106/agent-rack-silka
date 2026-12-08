# Tasks

## 1. Task force

- [x] 1.1 Define 3-5 real and bound tasks in `scripts/benchmark/tasks.json` (range, deliverable, verify) and verify that each has executable check
- [x] 1.2 Documenting in `docs/benchmarks/README.md` how they were chosen and how they run, and verifying that the documented command starts

## 2. Measurement

- [x] 2.1 Capture the use of tokens from the manager reported by the supplier on both roads and verify with a test that a data-free run is left as "data-free" (TB-02)
- [x] 2.2 Record quality per task (check to the first, repairs, breakages when mixing, out of reach) from `src/silka/metrics/` and verify with a test that the two roads use the same fields (TB-03)

## 3. Corrida e informe

- [x] 3.1 `scripts/benchmark/run.mjs` script that runs the two roads from the same commit and verify that it records it in the report (TB-01)
- [x] 3.2 Generar el informe en `docs/benchmarks/<fecha>.md` with the table, the target of 70% (cumple/no compliance) and limits, and verify with a fixed data test (TB-04, TB-05)
- [x] 3.3 Run the real benchmark once and commit the report; verify that the percentage comes out of the supplier's data (OpenCode cumshot with opencode/hy4-flash-free; the quality of that cumshot is not valid, see docs/benchmarks/2026-11-22.md)

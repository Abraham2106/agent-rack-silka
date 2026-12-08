# Tasks

## 1. Recipe

- [x] 1.1 Read and validate `silka.json` (setup, run, archive, copy, ports, runMode, shell, system variants) and check with schematic tests (WR-01)
- [x] 1.2 Run the commands with the declared shell and expanded variables in pwsh, cmd and bash, and check with tests in Windows

## 2. Copies and ports

- [x] 2.1 Copy `copy` and `.worktreeinclude` with respect to the `agent-containment` denial list, and check with a test (WR-02)
- [x] 2.2 Contiguous range of free ports under lock and `SILKA_*` variables, and check with two simultaneous tasks (WR-03)

## 3. Ciclo del workspace

- [x] 3.1 `run`, `stop` and `archive` with process tree closure before deleting, and check Windows on a live server (WR-04); run also `npm run e2e:worktree`
- [x] 3.2 `runMode: exclusive` and check with a test (WR-05)
- [x] 3.3 `silka.workspace.*` in Code Mode and CLI, documented, and verify that the example of README runs

# Tasks

## 1. Base

- [x] 1.1 `src/silka/doctor/` module with result format (point, state, cause, arrangement) and check with a test that the format is stable
- [x] 1.2 `silka doctor` and `--json` subcommand with output code and check with a test (DR-05)

## 2. Checks

- [x] 2.1 Node, agent-rack and effective config with the worktrees folder allowed; check with a config that does not cover it (DR-01)
- [x] 2.2 Live Hubs and Briggs, and if a bridge started before the last commit; check with simulated processes (DR-02, DR-03)
- [x] 2.3 CLIs installed and session agents; check with a test PATH
- [x] 2.4 Orphan Worktrees, `node_modules` links, search of the parts and size of notes and logs; check with a test directory

## 3. Guarantees

- [x] 3.1 Proof that doctor does not change files or processes (DR-04)
- [x] 3.2 Documenting `silka doctor` in the README and in the help of the CLI and verifying that the example runs

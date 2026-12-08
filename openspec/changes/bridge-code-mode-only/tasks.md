# Tasks

## 1. Parity before cutting

- [ ] 1.1 List the classic bridge tools and their equivalent method in `silka.d.ts`; add those missing and verify with a test that each tool has equivalent (BC-04)

## 2. Minimum area

- [ ] 2.1 The bridge exposes only `silka_search` and `silka_execute` by default and verifies with a listing test (BC-01)
- [ ] 2.2 Clear error when calling a classic tool in default mode, with the alternative in Code Mode, and check with a test (BC-02)
- [ ] 2.3 `SILKA_BRIDGE_TOOLS=all` compatibility mode with previous intact behavior, and check with the existing bridge suite (BC-03)

## 3. Migration and measurement

- [ ] 3.1 Update the `delegar`, `silka connect` and the documentation to use Code Mode, and verify that the examples run
- [ ] 3.2 Measure the fixed context of the bridge before and after with `/context` in a new session and register it in `docs/benchmarks/` (BC-05)
- [ ] 3.3 Prove with a real Claude Code session that delegating with Code Mode continues to work (run also `npm run e2e:worktree`)

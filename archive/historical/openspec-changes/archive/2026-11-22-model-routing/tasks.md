# Tasks

## 1. Tabla

- [x] 1.1 `src/silka/routing.mjs` module that loads and validates `.silka/routing.json` with default values, and verify with `node --test test/routing.test.mjs` (MR-01, MR-02)
- [x] 1.2 `silka routing show` that prints the effective table, and verify with an output test

## 2. Resolution

- [x] 2.1 Solve agent and model in `startPendingSessions` (explicit, table, default), and check with a fake-hub test that reviews the `agent_session_create` payload (MR-03, MR-04)
- [x] 2.2 Fall to the following model if `models.mjs` marks one not available, and check with a test (MR-06)

## 3. Registration

- [x] 3.1 Save role, agent, model and rule in the task and show them on the card, and check with a card test (MR-05)
- [x] 3.2 Check that without `routing.json` the cycle does not change, and check with `npm test` complete and `npm run spec:validate`

Real verification: this change touches the task cycle; do not say "checked" without running `npm run e2e:worktree`.

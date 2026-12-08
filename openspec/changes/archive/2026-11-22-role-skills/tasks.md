# Tasks

## 1. Lectura

- [x] 1.1 `src/silka/skills.mjs` module that reads and validates skills with role and reach header, and verify with `node --test test/skills.test.mjs` (RS-01, RS-05)
- [x] 1.2 `silka skills ls` and `--json`, and check with an output test (RS-04)

## 2. Injection

- [x] 2.1 Role and range selection with 3 KB cap, reusing `src/silka/memory.mjs` selection, and test-checking (RS-02, RS-03)
- [x] 2.2 Antepose skills with `memoryPrefix` in `startPendingSessions`, and check with a false hub test that the payload contains them

## 3. Contenido inicial

- [x] 3.1 Write a short slill for role in `.silka/skills/` (e.g. release the `node_modules` junction before deleting a worktree), and check with `silka skills ls`
- [x] 3.2 Run `npm test` and `npm run spec:validate`, and check that they pass

Real verification: touch the order; run `npm run e2e:worktree` before saying "checked."

# Tasks

## 1. Entrada y revisor

- [x] 1.1 `src/silka/review/auto.mjs` module that forces the order with only diff and spec, and verify with `node --test test/review-auto.test.mjs` (RG-01)
- [x] 1.2 Choose an agent other than the implementator (and the role model `revisar` if `routing` exists), and check with a test (RG-02)

## 2. Read-only

- [x] 2.1 Launch the reviewer in reading only and compare the status of the worktree before and after, and check with a false reviewer that writes (RG-03)

## 3. Findings and risk

- [x] 3.1 To determine findings (severity, file, motif) as data and save them in the tab, and to verify with a test (RG-04)
- [x] 3.2 Serious finding increases the risk in `src/silka/tasks/risk.mjs`, and verify with a risk test (RG-05)
- [x] 3.3 Show findings on the tray and tolerate the reviewer failure, and check with a tray test (RG-04, RG-06)
- [x] 3.4 Run `npm test` and `npm run spec:validate`, and check that they pass

Real verification: touch the task cycle; run `npm run e2e:worktree` before saying "checked."

# Tasks

## 1. Detection

- [x] 1.1 Remove from `src/silka/doctor/checks.mjs` the detection of agents to a shared module without changing the doctor output, and check with `node --test test/doctor.test.mjs`
- [x] 1.2 `src/silka/setup/` module using this detection, and check with a test PATH without cursor (ST-01)

## 2. Plan y diff

- [x] 2.1 Calculate the files and contents to write (effective config and bridge) and their diff against the existing, and check with a diff test on a temporary folder
- [x] 2.2 `silka setup` subcommand in default dry-run, and verify that no file changes (ST-02)

## 3. Aplicar

- [x] 3.1 `--apply` writes with `writeAtomic` only under the Silka config folder, and verify with a test that the simulated global config remains intact (ST-03)
- [x] 3.2 Idempotencia y `--json`and check with a double-run and an output test JSON (ST-04, ST-05)
- [x] 3.3 Run `npm test` and `npm run spec:validate`, and check that they pass

Real verification: plays config of the hub; run `npm run e2e:worktree` before saying "checked."

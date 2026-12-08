# ADR-12 (R04b): Let a workspace opt out of automatic memory

Status: proposed. Builds on R04a.

## Decision
Use a single optional boolean, `automaticMemory`, in the existing root
`silka.json`. Its default preserves shipped behavior. An explicit false omits
the automatic task prefix, learned advice from the project-state block, startup
seeds, and learning writes on setup or verification failure. An invalid recipe
does not trigger optional writes or injection and still uses the existing
recipe diagnostic. No store migration, plugin framework, or extra prompt rule.

## Behavior to preserve
The project-state block still carries explicit decisions; inspection and the
`silka memory` CLI/Code Mode commands still work, as do notes and scoped skills.
This is a context/automation preference, not an access restriction. Turning it
off does not deny reading memory on demand and does not remove any history.
New operations use the current repo recipe. The switch does not affect a prompt
already delivered to a worker or mutate a running task.

## Protocol and ablation
Run `node --test --import ./test/setup-env.mjs test/memory-boundary.test.mjs test/workspace-recipes.test.mjs`.
The paired fixture sends the same task on/off in an isolated repo. Compare the
outbound prompt for scoped learning and the shared skill/deliverable. Assert the
same verification failure, byte-identical ledger after verification and setup
failures with automation off, explicit data still accessible, and original
history preserved upon re-enable. Invalid values are rejected, not coerced.
This compares behavior, not model performance. Do not change the global default
without a separate quality and context-cost experiment. Run on Windows before
merging the runtime change.

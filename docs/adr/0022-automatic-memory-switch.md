# ADR-0022 (R04b): Let a workspace opt out of automatic memory

> Formerly ADR-12 (ADR-12-automatic-memory-switch.md).

Status: proposed. Builds on ADR-0021.

## Decision

One optional boolean, `automaticMemory`, in the root `silka.json`; the default
preserves shipped behavior. Explicit `false` omits the automatic task prefix,
learned advice from the project-state block, startup seeds, and learning
writes on setup/verification failure. An invalid recipe triggers no optional
injection or writes and still yields the existing recipe diagnostic. Invalid
values are rejected, never coerced.

Preserved: explicit decisions in the project-state block, memory inspection
(CLI/Code Mode), notes, scoped skills, and all history. This is a context
preference, not an access restriction, and it does not affect a prompt already
delivered or a running task. Do not change the global default without a
separate measured quality/context-cost experiment.

Pointer: `src/silka/tasks/recipe.mjs`, `test/memory-boundary.test.mjs`,
`test/workspace-recipes.test.mjs`.

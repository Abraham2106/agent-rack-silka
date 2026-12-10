# ADR-0019 (R01): Measure the Rack boundary before moving modules

> Formerly ADR-09 (ADR-09-rack-boundary-baseline.md).

Status: proposed. This is a baseline and regression guard, not a packaging change.

## Decision

Measure actual ESM loads (including dynamic imports) on the real hub, direct
CLI, and bridge entrypoints before moving modules; a missing probe must not
pass green. Reject TUI and tracked Runs loads in the direct hub/CLI lane.
Record the legacy bridge's eager Runs imports as an inventoried exception to
prevent growth — do not claim disabled Runs is absent from the bridge import
graph until ADR-0020 removes the exception. Change no production CLI, help,
tool schema, prompt, or install surface in the baseline.

Rejected: a second hub fixture (reuse the authenticated delegation E2E),
classifying memory/notes as removable from this trace, and any packaging
framework for enforcement.

Pointer: `test/rack-boundary.test.mjs`, `scripts/e2e-delegation.mjs`.

# ADR-0020 (R02): Make the Runs opt-in a real load boundary

> Formerly ADR-10 (ADR-10-runs-opt-in-boundary.md).

Status: proposed.

## Decision

Load the Runs connector only when its private profile contains
`persistentRuns: true`. Absent, false, or wrongly typed grants no Runs tool,
module load, store, or GitHub side effect. Reject disabled `watch-runs` and
`watch-completion --run` before loading the observer, even with a saved
delivery; plain `watch-completion` stays as the legacy route. Enabled clients
keep the same tools, operation metadata, and evidence.

Rejected: a public plugin contract, package split, new prompt/schema, or
receipt migration.

This removes the R01 bridge allowlist from ADR-0019: the gate is the optional
loads going from four to zero on the off-lane, not timings.

Pointer: `test/rack-boundary.test.mjs`, `scripts/e2e-delegation.mjs`.

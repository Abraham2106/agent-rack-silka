# ADR-10 (R02): Make the Runs opt-in a real load boundary

Status: proposed.

## Decision
Load the existing Runs connector only when its private profile contains
`persistentRuns: true`. The base connector still owns its existing transport
and authorization; Runs adds its tools only after that check. No public plugin
contract, package split, new prompt, schema change or receipt migration.

## Spec
- An absent, false or incorrectly typed flag grants no Runs tool, module load,
  store or GitHub side effect. Reject disabled `watch-runs` and
  `watch-completion --run` before loading the observer, even with a saved
  delivery. Plain `watch-completion` stays available as the legacy route.
- Enabled clients retain the same tools, operation metadata and evidence.
  Running the enabled E2E alongside the disabled lane protects both routes.

## Protocol and comparison
Run `node --test test/rack-boundary.test.mjs` and
`node scripts/e2e-delegation.mjs` after dependency/native setup. The CLI
regression covers omission, false and a string flag and checks the cached
legacy delivery. Remove the R01 bridge allowlist: the authenticated off-lane
E2E must observe zero tracked Runs/TUI loads and no Runs store. Compare the same
instrumented routes and environment against R01; the gate is four optional
loads to zero, not milliseconds, token savings or source lines.

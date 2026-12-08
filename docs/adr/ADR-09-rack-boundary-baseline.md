# ADR-09 (R01): Measure the Rack boundary before moving modules

Status: proposed. This is a baseline and regression guard, not a packaging change.

## Decision

Rack retains the ability to launch, observe and resume sessions using the existing
shim, worktrees, permissions and notes. Reuse the authenticated delegation
end-to-end test rather than maintaining a second hub fixture. Instrument actual
ESM loads in the test processes, including dynamic imports. Do not change the
production CLI, its help, tool schema, prompt, or install surface.

Reject TUI and tracked Runs module loads in the direct hub/CLI lane. The legacy
bridge opens with Runs disabled but still imports four related modules. Record
that inventory and prevent growth until R02 removes the eager loading. Do not
classify memory or notes as removable based on this trace: they have their own
behavioral boundaries. No package framework is needed to enforce this decision.

## Spec and protocol

- Start an isolated authenticated loopback hub with the existing synthetic
  worker. With Runs omitted, assert the exact six legacy MCP tools, launch and
  reconnect to the same session, and check the second turn and another project.
  List the same session using the real direct CLI.
- Reject blocked imports even if lazy; the negative control intentionally loads
  TUI and Runs directly. The load trace must include the actual hub, direct
  command and bridge entrypoints so a missing probe cannot turn a pass green.
- Verify the inactive phase did not create a Runs store. The existing enabled
  fixture still exercises receipts, follow-up and isolated worktrees. Neither
  path requires a live model, GitHub credentials or the user's checkout.
- Follow-up R02: remove the four-entry bridge exception and add the command
  opt-in tests. Preserve legacy `watch-completion` without `--run`. This PR
  does not claim that disabled Runs is absent from the bridge import graph.

Run `npm ci`, `npm run setup:native` where needed, then
`node --test test/rack-boundary.test.mjs` and
`node scripts/e2e-delegation.mjs`. Unset `SILKA_E2E_COMPLETION_PR` for local
measurement. For each repetition, record the JSON line prefixed `Rack baseline:`;
compare the same Node version, OS, probe and route. Readiness is an authenticated
MCP probe for the hub and first tool catalog for the bridge. Timings include
instrumentation; they are fresh process runs, not OS-cold performance or a CI
threshold. Module counts are unique ESM files under `src/silka` seen on each
path, not a static closure, dependency size or production line count.

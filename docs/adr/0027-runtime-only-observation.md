# ADR-0027: Observe a terminal turn without re-verifying its workspace

> Formerly ADR-17 (ADR-17-runtime-only-observation.md).

## Decision

The Rack adapter for Persistent Runs reads the authorized session's runtime
status, turn, and exit code without building the public result card, computing
Git changes, or reading verification evidence. Delegated-session ownership,
workspace authorization, and Hub reply validation stay in the path; the public
status still computes Git changes and verifies operator-provided evidence.
Receipt IDs, operation binding, GitHub signal, and delivery retries are
unchanged, and no cached state is returned.

Rejected: parallelizing the independent E2E fixtures (measured indistinguishable
from faster observation at the time; keep the simpler setup). Measured at the
time: terminal observation p50 dropped from hundreds of ms to a few ms on
Windows — a local hot-path comparison, not a wake benchmark.

Pointer: `test/delegation.test.mjs`, `test/persistent-runs.test.mjs`.

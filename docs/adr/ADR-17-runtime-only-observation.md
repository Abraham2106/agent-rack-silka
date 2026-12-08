# ADR-17: Observe a terminal turn without re-verifying its workspace

## Decision

The Rack adapter for Persistent Runs reads the authorized session's runtime
status, turn and exit code without building the public result card. The
existing delegated session ownership, workspace authorization and Hub reply
validation stay in the path. The public status still computes Git changes
and verifies operator-provided evidence. Receipt IDs, operation binding,
GitHub signal and delivery retries are unchanged. No cached state is returned.

Parallel preparation of the independent E2E fixtures was tried and dropped.
In ABBA order the base took 43.485 and 41.465 s; the experimental arm
with faster observation and parallel fixtures took 42.148 and 42.775 s.
That is indistinguishable here; retain the simpler fixture setup.

## Protocol

On an isolated real Git worktree, stub the Rack reply as a terminal turn.
Alternate the original public status used by the observer and the new
internal runtime observation, discarding an initial warm-up pair. Require
matching session ID, status, turn and exit code on every pair. Expected:
the runtime-only arm never computes Git changes or reads verification.
Run the focused delegation and Persistent Runs tests and the same E2E on
both trees, without a configured live PR target. Keep GitHub, network and
model latency out of the local measurement; report E2E timing separately.

Windows, 20 pairs: terminal observation p50 477.2 to 2.8 ms; p95 534.9 to
3.3 ms. Worktree reads including warm-up: 21 to 0. This is a local hot-path
comparison with simulated Rack status, not a GitHub-to-Dot wake benchmark.

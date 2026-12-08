# ADR-14: Separate the hub session capacity policy from the task manager

## Decision

Move the process-wide Rack saturation state, error classification, and warning
deduplication into one internal module. Keep the manager responsible for when
to start or resume work, and re-export its existing capacity bindings. Do not
add per-workspace state, new configuration, or a general retry framework.

Capacity changes on a different axis from task delivery: Rack reports a limit
shared by the supervisor, not a failed task or a workspace setting. The
extraction leaves task transitions and worker calls in the manager.

## Spec

- Match only the existing Rack capacity error; other errors follow the prior path.
- On rejection, set the same 30-second deadline and emit the same warning once.
- All manager instances in the process share the same state. After expiration,
  retry as before; emit recovery only after the existing successful start path.
- Preserve existing manager exports, log text, task states, and resume behavior.

## Verification protocol

Run the existing supervisor-level session-limit regression, across two workspaces, including paused
starts, retrial, recovery, and unrelated failures, then run the full suite:

    node --test --import ./test/setup-env.mjs test/session-limit.test.mjs
    npm test

This is a behavior-preserving extraction, not a performance claim. Compare the
moved function bodies against the previous tree rather than adding new timings.

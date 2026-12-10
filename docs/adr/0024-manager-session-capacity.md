# ADR-0024: Separate the hub session capacity policy from the task manager

> Formerly ADR-14 (ADR-14-manager-session-capacity.md).

## Decision

Move the process-wide Rack saturation state, capacity-error classification,
and warning deduplication into one internal module; the manager keeps when to
start/resume work and re-exports its existing capacity bindings. Match only
the existing Rack capacity error (others follow the prior path), keep the
30-second deadline and warn-once behavior, and share one state across all
manager instances in the process. Recovery is emitted only after the existing
successful start path.

Rejected: per-workspace state, new configuration, and a general retry
framework. Capacity is a shared supervisor limit, not a failed task or a
workspace setting.

Pointer: `test/session-limit.test.mjs`, then `npm test`.

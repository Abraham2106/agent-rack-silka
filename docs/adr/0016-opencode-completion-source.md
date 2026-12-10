# ADR-0016: Observe an existing OpenCode session without delegating it

> Formerly ADR-06 (ADR-06-opencode-completion-source.md).

**Status:** proposed.

## Decision

Opening a project from OpenCode does not register a Rack execution. Observe
the existing OpenCode session through its private loopback API, behind the
Runs observer. The turn key is (project ID, OpenCode session ID, exact user
message ID); the runtime session's canonical working directory must match the
authorized project root.

Never infer completion from idle status, a tool step, self-reported text, or
an internal database: require a persisted end-of-execution marker after the
exact V2 user message, or a terminal assistant reply to the exact V1 user
message. Only runtime metadata enters the receipt (exit code stays `null`,
verification stays `not_verified`); delivery reuses the same opaque event.

Rejected: minting a Rack task for an external session, reading OpenCode's
SQLite, guessing ports, or starting another agent to claim observation.

Pointer: `src/silka/opencode-observer.mjs`, `test/opencode-observer.test.mjs`.

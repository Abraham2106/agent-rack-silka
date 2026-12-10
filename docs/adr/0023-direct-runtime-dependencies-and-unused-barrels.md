# ADR-0023: Declare runtime imports and remove unused barrel files

> Formerly ADR-13 (ADR-13-direct-runtime-dependencies-and-unused-barrels.md).

## Decision

Declare Zod 4.6.7 as a direct dependency: the MCP adapter imports it at
runtime and previously resolved it only transitively. This is a narrow
exception to ADR-0009, at the already-locked version — no new runtime library,
lockfile change, schema, CLI, or entry-point change.

Delete the unused re-export barrels (tasks, review, metrics, merge,
integration, context) after checking static/dynamic callers; keep the
implementations, CLI entry points, and live setup/doctor/Code Mode indices.
Keep context assembly and its reference reader: they implement the
context-metrics spec with tests and have a live Code Mode consumer, even
though the task manager does not call them.

Pointer: `package.json`, `npm ls zod --depth=0`, `npm test`.

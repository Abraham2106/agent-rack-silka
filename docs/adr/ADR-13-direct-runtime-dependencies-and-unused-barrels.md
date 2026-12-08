# ADR-13: Declare runtime imports and remove unused barrel files

## Decision

Declare Zod 4.6.7 as a direct dependency. The MCP adapter imports it at runtime and already resolved this version transitively; relying on another package to install it is accidental. This is a narrow exception to ADR-0009's list, not a new runtime library or a rewrite of MCP validation.

Delete the unused re-export files for tasks, review, metrics, merge, integration, and context. Keep the implementation modules, CLI entry points, and live setup, doctor, and Code Mode indices. Keep context assembly: it implements the context-metrics specification and has tests, even though the current task manager does not call it. The context reference reader also has a live Code Mode consumer.

## Acceptance and reproduction

- No changes to CLI commands, MCP schemas, exported package entry points, or the lockfile's resolved Zod artifact.
- Check tracked source, tools, docs, specs, and tests for static and dynamic callers before removing a file. All six were internal, with no callers or package exports.
- From a fresh checkout: `npm ci`, `npm ls zod --depth=0`, `npm run silka -- --help`, and `npm test`. The direct dependency must resolve to the pre-existing locked version and the existing behavioral suites must still pass.

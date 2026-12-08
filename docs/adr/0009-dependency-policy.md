# ADR-0009: Policy of external dependencies (anti "snowball")

- Status: Accepted
- Date: 2026-11-21

## Context
There are many useful open source projects: Graphify, Serena, cxpak, RTK, MCP Agent Mail, Beads, container-use, Mem0... Integrate them all would convert to Silka in a fragile set of foreign bugs, disaligned versions, incompatible licenses and heavy installation.

## Decision
Add a dependency **only** if it meets all of these criteria:
1. Solve something from the core that would be expensive to build, or it is a **standard protocol**, not a library.
2. It has active maintenance: commits in the last three months and published releases.
3. It is licensed **MIT, Apache-2.0 or BSD**. No AGPL or GPL or licenses with additional clauses.
4. Integrate external tools via MCP or CLI. They must remain **optional** and Silka must work without them.
5. It has a fixed version and a **contract test**.
6. It delivers a **measured** benefit in our repository (tokens or quality), with a switch to turn it off.

The units in process (npm core packages) are limited to the current ones: agent-rack, `@modelcontextprotocol/sdk` and Ink and React. Add one more requires an ADR.

## Consequences
- (+) The core is kept small, auditable, and installable with `npm install`.
- (−) Some capabilities come later because they are built or measured before they are adopted.
- Assessment register: Graphify (optional, already integrated), basic-memory (rejected: AGPL-3.0), Mem0/Letta (rejected: do not contribute to the core), RTK, Serena and cxpak (candidates, to be measured).

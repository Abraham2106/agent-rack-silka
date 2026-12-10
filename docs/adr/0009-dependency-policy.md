# ADR-0009: Policy of external dependencies (anti "snowball")

- Status: Accepted
- Date: 2026-11-21

## Decision

Add a dependency only if all hold: it solves an expensive core problem or is a
standard protocol; actively maintained with releases; MIT/Apache-2.0/BSD
only; integrated via MCP/CLI, optional, with Silka working without it; fixed
version plus a contract test; measured benefit in this repo with an off switch.

At decision time the in-process npm core was agent-rack,
`@modelcontextprotocol/sdk`, Ink, and React — one more requires an ADR (list
stale; see `package.json`; Zod was added by ADR-0023).

Assessment register at the time: Graphify optional/integrated; basic-memory
rejected (AGPL); Mem0/Letta rejected (not core); RTK, Serena, cxpak candidates
to measure.

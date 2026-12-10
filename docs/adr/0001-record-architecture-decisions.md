# ADR-0001: Record architecture decisions

- Status: Accepted
- Date: 2026-11-21

## Decision

Record decisions affecting structure, security, concurrency, dependencies, or
quality attributes as Nygard-style ADRs in `docs/adr/NNNN-slug.md`. ADRs are
immutable: a changed decision gets a new ADR that supersedes and links the old.

Rejected: README-only notes (no history or alternatives) and an external wiki
(not versioned with the code).

Consequences: the traceability matrix and ARCHITECTURE.md link to specific
decisions; agents read the ADR before touching an area.

Pointer: index in `ARCHITECTURE.md` at the repository root.

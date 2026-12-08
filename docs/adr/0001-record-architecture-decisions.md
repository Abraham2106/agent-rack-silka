# ADR-0001: Record architecture decisions

- Status: Accepted
- Date: 2026-11-21

## Context
Silka grew in phases, with decisions made in conversation: the bridge, the queue, the sandbox, the worktrees. Without a record, the rationale is lost and the same decisions get revisited.

## Decision
Each decision that affects structure, security, concurrence, dependencies or quality attributes is recorded as ADR in `docs/adr/NNNN-titulo.md`. The format is that of Michael Nygard: context, decision, alternatives, consequences and status. ADR are immutable: if a decision changes, a new one is written that * replaces * the previous one and is linked to each other.

## Alternatives
- Documenting only in the README: there is no history or alternatives.
- External Wiki: is separated from the code and is not versed with it.

## Consequences
- (+) The traceability matrix can link to specific decisions.
- (+) An agent can read the ADR before touching an area.
- (−) Write them up costs some time. It is mitigated with short templates.

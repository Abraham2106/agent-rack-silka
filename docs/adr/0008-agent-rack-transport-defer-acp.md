# ADR-0008: Keep agent-rack as the v1 transport and defer ACP

- Status: Accepted
- Date: 2026-11-21

## Decision

v1 keeps agent-rack (plus the agent shim) as transport. Features build on
Silka's own session interfaces (create, send, interrupt, state, events) so a
later migration to ACP is a replacement, not surgery. Migrate only when the
adapters break again or ACP-only capability (live sessions, interactive
permissions) is needed — by a future ADR.

Rejected: migrating to ACP now (base change delays v1 with no immediate
builder benefit).

Consequence accepted: adapter fragility remains risk R-07. See
`docs/architecture/atam.md`.

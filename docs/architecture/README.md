# Silka architecture

Entry point. Start with `ARCHITECTURE.md` at the repository root (one line per
ADR), then the documents below. Historical material is in
`archive/historical/` (including the former traceability matrix and v1
checkpoint table).

Lifecycle: Proposal → Spec approved → In development → Verified (QA) →
Delivered.

| Document | Contents |
|---|---|
| [overview.md](overview.md) | C4 context and containers |
| [security.md](security.md) | Threat → control → test pointers, residual risks |
| [atam.md](atam.md) | Risk themes and tradeoffs T-1…T-5 |
| [concurrency.md](concurrency.md) | Invariants I-1…I-7 and lock/test pointers |
| `../adr/` | Decision records (index: repo-root `ARCHITECTURE.md`) |
| `../specs/silka-v1.md` | Principles P1–P8 and thesis |
| `../../openspec/specs/` | Kept judgment requirements per capability |

Traceability (requirement → spec → ADR → code → test) version before this
prune: `archive/historical/architecture/traceability.md`.

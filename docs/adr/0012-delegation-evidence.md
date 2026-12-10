# ADR-0012: Separate reported, observed, and verified evidence

> Formerly ADR-02 (ADR-02-delegation-evidence.md).

**Status:** Candidate implementation. Deterministic tests cover the contract; the independent-judge ablation is still pending.

## Judgment

Status separates what the worker reports, what the coordinator observes
(hub status, runtime `exitCode` or `null`, Git changes), and what a trusted
acceptance check verifies. `completed` is session lifecycle, not a pass, and
not proof of a successful CLI exit when no exit code is provided.

A valid check is bound to the inspected artifact's fingerprint; once the
artifact changes, the new artifact is `not_verified` (historical evidence is
kept). Missing/unavailable verification is `not_verified`, never `failed` or
`passed`. Commands proposed by the worker are never run as its own verifier.

Rejected: treating every `completed` as a pass, storing whole transcripts as
evidence, and auto-running worker-supplied commands.

Pointer: `src/silka/delegation.mjs`, `test/delegation-evidence.test.mjs`.

# ADR-0002: Save tokens through architecture without losing information

- Status: Accepted
- Date: 2026-11-21
- Related: ADR-0003, ADR-0010; principles P1–P8 in `docs/specs/silka-v1.md`

## Decision

Save tokens only with mechanisms that preserve meaning: code waits, polls,
verifies, and merges (the model receives results, not process); detail stays
available by reference (`diff:`, `log:`, `transcript:`, `out:`) and is never
discarded; interfaces are minimal and discovered on demand; the stable prefix
goes first and unchanged for prompt cache; only identifiable noise is filtered
(code, requirements, errors, and diffs are never compressed); every optimization
is validated on both token use and quality, and reverted if quality drops.

Rejected: model-based compression/summarization of task prompts (allowed only
on optional noise, measured) and hard per-task token limits (use alerts).

Pointer: `openspec/specs/context-metrics/spec.md`, `docs/specs/silka-v1.md`.

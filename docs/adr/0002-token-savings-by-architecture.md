# ADR-0002: Save tokens through architecture without losing information

- Status: Accepted
- Date: 2026-11-21
- Related decisions: ADR-0003, ADR-0010; [silka-v1 §2](../specs/silka-v1.md)

## Context
The value of Silka depends on delegating a lot of work without multiplying the cost. Common saving techniques (truncate context, summon in an irreversible way, compress the prompt) reduce quality silently. The builder requires that the savings do not affect the result.

## Decision
Silka saves tokens only with mechanisms that **preserve meaning**:
1. The model receives results, not processes. Code handles waiting, polling, verification, and merges.
2. Details remain available **by reference** (`diff:`, `log:`, `transcript:`, `out:`). Nothing is discarded.
3. The interfaces are minimal and are discovered on demand (Code Mode, ADR-0003).
4. The stable goes first and always the same, to take advantage of the prompt cache.
5. Only identifiable noise is filtered (progress, repeated logs, passing tests). Code, requirements, errors and diffs are never compressed.
6. Each optimization is validated by measuring both quality and token use. Revert optimizations that reduce quality.

## Rejected alternatives
- Compression with a model (e.g. LLMLingua) on task prompts: you can delete requirements. It is allowed only on noise, as optional, and measured.
- Tokens hard limits per task: they cut legitimate work. Use alerts rather than hard cutoffs.

## Consequences
- (+) The savings are auditable and reversible.
- (+) Quality is protected by an explicit metric (NFR-QUA-01).
- (−) It requires the construction of a reference and measurement warehouse before it can claim savings.

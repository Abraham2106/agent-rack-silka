# ADR-0010: Measuring tokens and quality together, by task, with declared source

- Status: Accepted
- Date: 2026-11-21
- Related: ADR-0002

## Decision

Record one metrics event per task in `.silka/metrics.jsonl`: agent, model,
input/output and cache tokens, turns, time, verify result, first-try approval,
and the declared source of each number. A CLI that reports nothing is recorded
as `null` with source `"sin dato"` — never estimated in silence. An ADR-0002
optimization is accepted only if, on the same task set, tokens drop without
lowering the approved verify rate.

Pointer: `src/silka/metrics/fields.mjs`,
`openspec/specs/context-metrics/spec.md`, `test/metrics.test.mjs`.

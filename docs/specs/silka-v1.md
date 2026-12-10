# Silka v1: delegate in batch, fewer tokens by design

State: proposal for approval.

## Thesis

With parallel tasks the bottleneck moves to delegating (write N tasks, launch)
and reviewing (read N diffs, decide, merge). Silka v1 solves batch launching
and batch verification with confidence, spending fewer tokens by design, not
by cutting information.

## Principle: the model receives results, not process

Deterministic work is code; what stays out of context is stored and requested
by reference.

| # | Principle | NOT done |
|---|---|---|
| P1 | Data stays where produced (hub/`.silka/`); only filtered results enter context | Pasting logs "just in case" |
| P2 | By reference, not copy (`task:`, `diff:`, `log:` ids) | Irreversible summarization |
| P3 | Minimum interfaces: 2 Code Mode tools, typed API on demand | Loading ~20 tool definitions per turn |
| P4 | Code waits, tests, diffs, launches, merges, re-verifies | A model turn to "check if done" |
| P5 | One shot per intent ("launch 5, wait, cards") | 20 chained calls through context |
| P6 | Exact, not bulky: pointer map, exact symbols | Reading whole files/repos |
| P7 | Never compress payload; filter only noise | Shrinking an error/requirement to save |
| P8 | Measure tokens + quality together; revert if quality drops | Savings claims without measurement |

API detail: `src/silka/codemode/silka.d.ts`, `limits.mjs`,
`openspec/specs/code-mode/spec.md`.

## Anti-snowball scope

Out of v1: Mem0/Letta, model routers, recipe catalogues, local models, ACP
transport, Serena/cxpak/RTK. Each enters only with maintenance, MIT/Apache
license, optional separate process, fixed version, contract test, measured
benefit (ADR-0009).

# Manager token benchmark

Measures manager input-token savings from delegating with Silka (Code Mode)
vs. working solo (goal NFR-TOK-01: ≥70% less at equal/better quality). Tasks
are fixed in `scripts/benchmark/tasks.json` (hash recorded in each report).

## How to run

From `scripts/benchmark/run.mjs` (check with `--help`):

```
node scripts/benchmark/run.mjs --help
node scripts/benchmark/run.mjs                   # plan only, calls no provider
node scripts/benchmark/run.mjs --confirm-spend   # both paths, real provider quota
```

Optional: `--provider claude|opencode`, `--standalone-model <m>`,
`--silka-model <m>`. Working tree must be clean; each task runs in a temporary
detached worktree at the current commit.

## Comparability

Changing `scripts/benchmark/tasks.json` invalidates comparison with previous
reports. Tokens come from the provider report, never estimated; missing usage
is reported as no data and yields no savings figure.

Dated results live in `archive/historical/benchmarks/` (the runner still
writes new reports to `docs/benchmarks/<date>.md`).

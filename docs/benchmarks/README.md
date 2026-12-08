# Manager token benchmark

It measures how much is saved in the manager's input tokens when it delegates with Silka (Code Mode) versus
working solo, and whether the v1 goal is met (NFR-TOK-01: at least 70% less, with equal or better quality).

## What is compared

- **Solo path:** the manager solves each task without Silka.
- **With-Silka path:** the manager delegates the same task with Silka (Code Mode).

Both paths start from the same commit and use the same instructions, defined in
`scripts/benchmark/tasks.json` (3 tasks, each with its `verify`).

## How the tasks were chosen

They are small, real changes to the repo itself, with a verify that already exists in the suite
(`test/metrics.test.mjs`, `test/codemode.test.mjs`).
They are few on purpose: the benchmark consumes real quota and each run runs each task twice. Each task declares its
allowed paths (`permitidos` key in tasks.json) to count out-of-scope files. Changing the task file invalidates comparison with
previous reports; the report keeps its sha256 for verification.

## How to run

```
node scripts/benchmark/run.mjs --help
node scripts/benchmark/run.mjs                      # only shows the plan, spends nothing
node scripts/benchmark/run.mjs --confirm-spend    # run both paths using real provider quota
```

Options: `--standalone-model <m>` and `--silka-model <m>` to set the model for each path.

Requirements: the working tree must be clean (the benchmark starts from a commit), and `claude` must be
on the PATH. Every task runs in a temporary detached worktree at that commit.

## What is measured

- **Tokens from the provider report** (input, output, cache, and cost)
  (`claude -p --output-format json`). They are never estimated from characters. If a run reports no usage,
  the cell says "no data" ('sin dato') and the report calculates no savings.
- **Quality**, measured with the same yardstick on both paths: first-pass verify, repairs, merge breakage
  and out-of-scope files.

## Where is the report?

`docs/benchmarks/<date>.md`: commit, task-file sha256, models, comparison table, savings,
70% goal verdict and measurement limits. Savings at lower quality are shown
as such, never as net improvement.

## Limits

- It only counts the manager's tokens; the internal tokens of each delegated agent are excluded.
- One run per path and task: run-to-run variance is not measured.
- Small repo tasks: they do not represent all the work of a project.
- Repair and merge-breakage figures stay 'sin dato' until the Silka runner
  records them; without them, quality cannot be declared equal or better.

# Benchmark de tokens del manager

It measures how much is saved in the manager's input tokens when he delegates with Silka (Code Mode) versus
work alone, and if the goal v1 is met (NFR-TOK-01: at least 70% less, with equal or better quality).

## What is compared

- **Camino alone: ** the manager solves each task without Silka.
- **Camino with Silka: ** the manager delegates the same task with Silka (Code Mode).

Both roads start from the same commit and use the same instructions, defined in
`scripts/benchmark/tasks.json` (3 tasks, each with its `verify`).

## How the tasks were chosen

They are small and real changes on the repo itself, with a check that already exists in the suite
(`test/metrics.test.mjs`, `test/codemode.test.mjs`).
actual share and each run runs each task twice. Each task declares its `permitidos` routes
to count the files out of reach. Change the task file invalidates comparison with
previous reports; the report keeps its sha256 for verification.

## How to run

```
node scripts/benchmark/run.mjs --help
node scripts/benchmark/run.mjs                      # solo muestra el plan, no gasta nada
node scripts/benchmark/run.mjs --confirm-spend    # run both modes using real provider quota
```

Options: `--standalone-model <m>` and `--silka-model <m>` to set the model for each path.

Requirements: the working tree must be clean (the benchmark part of a commit), and `claude` should
Every task runs in a temporary worktree detached in that commit.

## What is measured

- **Tokens from the ** (input, output, cache, and cost) report that the supplier returns
  (`claude -p --output-format json`). They are never estimated by characters. If a cumshot does not bring use,
  The cell says "no data" and the report does not calculate savings.
- **Calidadi** with the same rod on both roads: check the first, repairs, breakages to the
  mix and files out of reach.

## Where is the report?

`docs/benchmarks/<fecha>.md`: commit, sha256 tasks, models, comparative table, saving,
70% goal verdict and measurement limits. A savings with lower quality is shown
como tal, nunca como mejora neta.

## Limits

- It only counts the manager's tokens; the internal tokens of each delegated agent are out.
- A running by way and by task: the variance is not measured.
- Small repo tasks: they do not represent all the work of a project.
- The repair and breaking figures when mixing are "undated" until the Silka runner
  record; without them, quality cannot be declared equal or better.

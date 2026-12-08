# ADR-0006: Use a single merge writer and re-verify before merging

- Status: Accepted
- Date: 2026-11-21
- Related decisions: ADR-0005; [F4](../specs/features/F4-merge-queue.md); [concurrency.md](../architecture/concurrency.md)

## Context
Several tasks approved almost at the same time can be broken between each other by mixing, even if each has passed its verifications separately (* semantic merge * problem). In addition, two processes that mix at a time on the main branch can corrupt the state.

## Decision
- A single process, the hub, owns the merge queue (pattern * single writer *). An approval only **enqueues** the task. The hub processes one task at a time:
  1. rebase the task branch onto the current target branch;
  2. rerun `verify`;
  3. fast-forward the target branch.
- If it fails, the task goes to "in repair" and returns to your session with the complete error.
- The property of the tail is guaranteed with a owner lock with * fencing token * (see H1 in concurrency.md). If there are two hubs, only the one with the existing token can mix.

## Alternatives
- **Merge in parallel when tasks do not share files:** it is faster, but does not detect semantic ruptures. It is left as future optimization, only for the speculative verification phase.
- **GitHub merge queue**: requires remote and CI, and is not linked to agent sessions.

## Consequences
- (+) The main branch is verified before every merge.
- (+) The decision is attributed to a specific task.
- (−) The performance is limited by the duration of `verify`. It is measured (F5) and, if it is the bottle neck, the speculative verification is evaluated.

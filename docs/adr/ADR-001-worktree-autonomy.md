# ADR-001: Autonomy in an authorized worktree

- Status: Proposed
- Scope: Project-scoped delegation initiated by an authorized local client
- Related: [Autonomy specification](../specs/worktree-autonomy.md), [ablation protocol](../evals/worktree-autonomy-ablation.md)

## Context

Silka already pins a project to a Git commit, creates a worktree per delegated task, and passes a task description and acceptance criterion to a worker. Adding a fixed sequence of actions would conflate the user's permission boundary with guesses about how a worker should solve the task.

## Decision

A delegation supplies the goal, acceptance criterion, project session, requested access, and idempotency key. Silka resolves the authorized repository, selects an eligible worker, and starts it in the task's worktree at the pinned commit. The worker chooses what to read, how to edit, and how to verify the change. Do not require a universal tool sequence, prompt recipe, or per-edit approval inside the agreed scope. Guidance can be optional until it shows a repeatable benefit.

Keep repository authorization and launch permissions outside the prompt. A Git worktree separates branches and files, not process privileges; it is not a sandbox. A worker that cannot meet the required access constraints is not eligible. Do not silently fall back to the original checkout, expand write access, or publish changes. This decision does not assume that a worker sandbox is independently attested just because a flag was passed.

## Alternatives and consequences

- A mandatory workflow makes executions more uniform but can add context, delay, and retry loops without improving the result.
- An unrestricted worker can be flexible but does not preserve the project owner's access boundary.
- A small contract shifts effort from prompting to worker eligibility, external verification, and clear failures.

## Acceptance evidence

Use a disposable repository for an uncached, real-client handoff. Delegate one bounded edit, confirm exactly that edit with Git, and compare the original checkout's HEAD and status before and after. Retry an identical request with the same key and check that it returns the same task session without a second launch. Compare optional guidance to the same minimal contract with permissions, model, tasks, and verifier held fixed before changing the default.

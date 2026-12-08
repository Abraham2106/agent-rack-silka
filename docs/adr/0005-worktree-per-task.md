# ADR-0005: A task, a branch and a `git worktree`

- Status: Accepted
- Date: 2026-11-21
- Related decisions: ADR-0006; [F2](../specs/features/F2-isolated-tasks.md); [concurrency.md](../architecture/concurrency.md)

## Context
Several agents working on the same tree step on the files. The attribution of changes becomes ambiguous (already seen in QA, E2E-3) and a verification can see changes in the middle of another task.

## Decision
Every v1 task runs in its own `git worktree`, **outside the repository**, at `<Silka data>/wt/<repo>-<hash>/<id>` (`%LOCALAPPDATA%\silka` on Windows, `~/.local/share/silka` in the rest; see amendment), on a branch `silka/<id>` created from the base commit. At the end it is verified within its worktree. Remove the worktree only after the task is merged or discarded, never while the session is active.

## Alternatives
- **Same tree with file leases **: lighter, but does not isolate the effects of verifications (build artifacts, tests).
- **Container by task** (container-use): also isolates ports and databases, but it is heavy and depends on Docker. It remains as a future option behind the interface `TaskIsolation`.

## Consequences
- (+) Verifications and attribution are accurate by task.
- (+) Reject or rule out is to delete the worktree and the branch.
- (−) Shared resources (ports, local bases, `node_modules`) are not isolated. The F2 spec defines installation by worktree and a port per configurable task.
- (−) There is more use of disk. It is mitigated with cleaning when mixing or dissolving and a live worktrees limit.

## Amendment (2026-11-21): worktrees outside the repository

The first version put them in `.silka/worktrees/<id>`, inside the repo. In practice, when a worktree
was lost with an agent working inside (folder without `.git`), git uploaded from folder, found the repo
and the agent wrote there (BUG-06, `docs/bugs/2026-11-21-registry-and-supervisor.md`).
repo, lose a worktree never falls into the main repo. By the way, the route is short, which helps with the limit
260 characters of Windows. In addition, Silka checks that the worktree is valid before starting, verify
or resume an agent, and the setup runs when creating the worktree (before the agent), not just before checking.

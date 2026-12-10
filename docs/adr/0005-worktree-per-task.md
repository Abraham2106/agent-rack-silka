# ADR-0005: A task, a branch and a `git worktree`

- Status: Accepted
- Date: 2026-11-21
- Related: ADR-0006, ADR-0011, `docs/architecture/concurrency.md`

## Decision

Every task runs in its own `git worktree` outside the repository, at
`<silka-data>/wt/<repo>-<hash>/<id>`, on branch `silka/<id>` from the base
commit. Verify inside the worktree; remove it only after merge or discard,
never while the session is live.

Amendment (2026-11-21): worktrees were first placed inside the repo; a lost
worktree with a running agent fell back to the main checkout (BUG-06, see
`archive/historical/bugs/2026-11-21-registry-and-supervisor.md`). Outside the
repo a lost worktree can never fall into the main repo. Silka validates the
worktree before start, verify, or resume, and runs setup at creation time,
before the agent.

Rejected: same-tree file leases (verifications not isolated) and containers
per task (heavy; future option behind `TaskIsolation`).

Pointer: `src/silka/tasks/worktree.mjs`, `test/worktree-guard.test.mjs`.
Worktree mechanics for autonomy are in ADR-0011, not repeated here.

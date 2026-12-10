# ADR-0028: Ask Git for branch and worktree identity together

> Formerly ADR-18 (ADR-18-git-worktree-identity.md).

Read the worktree's canonical Git common directory and full symbolic HEAD in
one process. Preserve the canonical-path and repository checks and require the
exact `refs/heads` ref; detached or mismatched HEAD fails closed. (Measured
at the time: ~1.46x faster identity validation on Windows; not a delivery
speedup.)

Pointer: `test/project-sessions.test.mjs`, `test/delegation-evidence.test.mjs`,
`test/task-envelope.test.mjs`.

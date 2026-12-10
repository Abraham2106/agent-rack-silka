# ADR-0011: Autonomy in an authorized worktree

> Formerly ADR-001 (ADR-001-worktree-autonomy.md).

- Status: Proposed
- Scope: Project-scoped delegation initiated by an authorized local client

## Decision

A delegation supplies goal, acceptance criterion, project session, requested
access, and idempotency key. Silka resolves the authorized repository,
selects an eligible worker, and starts it in the task's worktree at the pinned
commit (worktree mechanics: ADR-0005). The worker chooses what to read, how to
edit, and how to verify — no universal tool sequence, prompt recipe, or
per-edit approval inside the agreed scope.

Keep repository authorization and launch permissions outside the prompt. A
worktree separates branches/files, not process privileges; it is not a
sandbox. A worker that cannot meet the access constraints is not eligible; do
not silently fall back to the original checkout, widen write access, or
publish. Repeating the same key with the same input returns the same task; a
conflicting input under that key is rejected.

Rejected: a mandatory workflow (adds context/delay without proven benefit) and
an unrestricted worker (breaks the owner's access boundary).

Pointer: `docs/specs/worktree-autonomy.md`, `test/task-envelope.test.mjs`.

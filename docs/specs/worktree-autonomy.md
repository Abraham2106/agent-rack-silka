# Worktree autonomy specification

Status: Proposed. Implements [ADR-0011](../adr/0011-worktree-autonomy.md).
Evaluation: [ablation protocol](../../archive/historical/evals/worktree-autonomy-ablation.md).

## Contract

Project delegation supplies `projectSessionId`, `role`, `access`, `task`,
`acceptance`, and `idempotencyKey`. Silka resolves the authorized project
against locally registered roots, selects a worker eligible for the requested
scope, and starts it in a dedicated branch/worktree from the pinned commit
(ADR-0005). The current restricted route selects an eligible Codex worker;
opening a project from OpenCode does not make it an eligible project worker.

The task envelope states goal and acceptance and retains the existing result
contract; it prescribes no universal workflow, tool order, or skill set, and
adds no approvals for reversible actions within authorized scope. A worktree
is not a sandbox: access restrictions belong to the runtime. If the compatible
runtime is unavailable, fail clearly — do not widen access or fall back to the
original checkout. Publishing and merging are outside this specification.

Idempotency/ambiguity: repeated requests with the same key and input refer to
the existing task; conflicting input under that key is rejected. An ambiguous
launch stays ambiguous until reconciled and is never automatically reissued
under a new key.

Non-goals: no redesign of authorization, worker integration, reconnection UX,
or task receipts; no new verification ritual on the worker.

Offline checks (no live model): `node --test test/task-envelope.test.mjs` and
`node scripts/e2e-delegation.mjs` (synthetic hub/worker; a worktree diff does
not attest sandbox behavior, and fake transport does not prove real inference).

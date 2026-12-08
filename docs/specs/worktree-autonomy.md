# Worktree autonomy specification

Status: Proposed. Implements [ADR-001](../adr/ADR-001-worktree-autonomy.md). Evaluation: [ablation protocol](../evals/worktree-autonomy-ablation.md).

## Contract

The existing project delegation supplies `projectSessionId`, `role`, `access`, `task`, `acceptance`, and `idempotencyKey`. Silka resolves the authorized project against the locally registered roots, selects a worker eligible for the requested scope, and starts it in a dedicated branch and worktree from the pinned commit. The current restricted project route selects an eligible Codex worker; invoking OpenCode to open a project does not make it an eligible project worker.

The default task envelope states the goal and acceptance check and retains the existing result contract. It does not prescribe a universal workflow, tool order, or set of skills. No new approvals are added for reversible actions within the authorized scope. The Git worktree is not a sandbox; access restrictions belong to the runtime, not instructions. If the compatible runtime is unavailable, return a clear failure without widening access or falling back to the original checkout. Publishing and merging are outside this specification.

Repeated requests with the same key and input refer to the existing task. Conflicting input under that key is rejected. An ambiguous launch stays ambiguous until reconciled; it is not automatically reissued under a new key.

## Acceptance fixture

Use a clean disposable Git repo with no remote and a tracked `proof.txt` containing `before`. Register the root with the authorized local hub and use separate local client configs.

1. OpenCode opens a uniquely named demo project in Silka. Record project ID and base commit, and compare that commit against the fixture's starting HEAD.
2. Dot finds the project and delegates one edit to eligible Codex: replace the contents of `proof.txt` with one line, `silka-handoff-ok`. Repeat the identical delegation with the same key.
3. Check one retained task session, a single additional worktree from the pinned base, and exactly one tracked file changed there with the expected contents. OpenCode reads the same task through project status. Verify that HEAD, status, and contents in the original checkout are unchanged.
4. Report the actual runtime, evidence sources, and each unmet condition; fake worker transport tests do not establish real inference, and a worktree diff does not attest to sandbox behavior.

Known baseline: real local discovery from Dot was demonstrated. Do not infer a completed real edit from discovery, from a separate CLI session, or from synthetic tests.

## Non-goals

This specification does not redesign authorization, worker integration, reconnection UX, or task receipts. It does not impose a new verification ritual on the worker.

## Repeatable offline check

`node --test test/task-envelope.test.mjs` exercises the real delegation and worktree API against a synthetic hub, checks the exact dispatched acceptance and follow-up envelopes, and verifies the expected tracked-file change and original checkout with Git. `node scripts/e2e-delegation.mjs` exercises the existing full synthetic MCP path against the isolated local hub. Neither command should invoke a live model.

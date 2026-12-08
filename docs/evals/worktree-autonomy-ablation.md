# Ablation protocol: Minimal worktree task envelope

Status: Proposed; no measurements yet. [ADR-001](../adr/ADR-001-worktree-autonomy.md) · [specification](../specs/worktree-autonomy.md)

## Question

Does adding a generic prescribed workflow improve a real worker's task delivery enough to justify the extra guidance, when the worktree, permissions, and acceptance check stay unchanged? The initial comparison is not a test of removing permissions, limiting tools, or swapping models.

- **A, minimal:** Existing task, acceptance criterion, and result format, with no added workflow.
- **B, guided:** The same envelope plus one frozen process paragraph: “Inspect the relevant code, outline a plan, edit, run targeted checks, and review the final diff before reporting.” It is worker prompt guidance, not an extra permission or a gate.
  
Use one actual Codex model and version and record them, along with tool versions, baseline commit SHAs, worktree setup, and worker runtime settings. Fix launch mode, tools, repository snapshot, acceptance rubric, egress boundaries, and budget if one is already enforced. Do not inject additional stop conditions into one arm.

## Design

Pre-register two benign tasks against disposable, tracked fixtures. Include a one-file behavior change tested by fixture assertions and a small two-file change tested by a separate read-only verifier. Freeze expectations and the prompts before seeing results. Run three fresh sessions for each task in each arm (12 runs), in balanced or randomized paired order with new worktrees from the same commit and independent keys. Keep the verifier and other runs' results outside the worker context. Inspect run metadata for cross-arm leaks and discard a contaminated pair as a pair, with a recorded reason; do not silently drop service errors or negative outcomes. Never use personal repository data in the fixtures.

The judge sees normalized diffs and verifier results under opaque IDs, without arm labels, conversation notes, or branch names. Automated acceptance and Git observations are authoritative; optional human review can flag scope creep, not reinterpret the primary outcome after unblinding.

## Metrics and decision rule

Report counts of verified successes, original-checkout invariants, expected diff scope, time from accepted launch to verification, and tokens when available. List setup/provider errors, missing telemetry, and retries separately. Present per-task and paired outcomes; this small pilot cannot establish a universal model behavior.

Before running, adopt this default: keep A unless B yields at least two additional verified successes across the six task runs per arm, with no loss on either individual task and no regression in the agreed scope checks. If fewer than four comparable pairs remain, report inconclusive and repeat failed infrastructure pairs using the same frozen inputs. Time and tokens explain the tradeoff; they are not a substitute for verified success or permission boundaries. Record the freeze commit, actual sample, and decision, including a negative result.

## Offline evidence from this implementation

Run `node --test test/task-envelope.test.mjs`. This measures the exact UTF-8 bytes for two frozen dispatch messages before any hub or model framing. The legacy launch is 377 bytes and the new launch is 329 (−12.7%); the follow-up is 244 vs. 196 bytes (−19.7%). In both cases Silka-owned text is 48 bytes shorter. The same file independently checks tracked-file scope, unchanged original checkout, pinned base, and single-launch idempotence against a mocked hub and real local Git. The repository-wide synthetic MCP fixture also runs without model inference.

These are envelope measurements and behavior checks, not model token use, speed, quality, or the guided comparison above. A 100× improvement is a research target, not established by this result. No real-model trial was run.

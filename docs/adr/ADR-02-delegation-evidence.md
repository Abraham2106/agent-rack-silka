# ADR-02: Separate reported, observed, and verified evidence

**Status:** Candidate implementation. Deterministic tests cover the contract; the independent-judge ablation is still pending.

## Decision

**Context.** [Delegation](../../src/silka/delegation.mjs) returns the hub status and an optional worker summary. Project tasks also include [changes observed through Git](../../src/silka/project-sessions.mjs). A JSON summary does not prove its contents. A nonzero exit changes `completed` to `failed` only if the hub provides a numeric `exitCode`. If the hub's `getInfo()` omits it, `completed` describes the session lifecycle, not a successful CLI exit or an accepted task.

**Decision.** Add an evidence record to the status response. Distinguish what the worker reports, what the coordinator observes, and what an acceptance check verifies. Show “not verified” when there is no valid check. Do not add another coordinator, ship transcripts, or require a closing ritual in the prompt.

**Rejected alternatives.** Treating every `completed` as a pass confuses lifecycle with quality. Storing the entire conversation adds noise and exposure without clarifying the source of each claim. Automatically running commands supplied by the worker adds risk and lets it choose its own verifier.

**Consequence.** Some completed results will remain unverified, even when the artifact looks correct. The additional state lets users see what needs review without rereading the session.

## Status and acceptance contract

The first version is additive: keep `status`, `result`, and `changes` for existing clients. Add `evidence` for finished tasks:

| Group | Minimum fields or references | Meaning |
| --- | --- | --- |
| `reported` | Reference to `result` with source `worker` (structured) or `hub_summary` (unconfirmed origin), or explicit absence | The summary, files, and tests the worker claims. `structured` describes format, not truth. Do not duplicate the text across groups. |
| `observed` | Hub status; integer or null `exitCode`; for projects, branch, pinned base, and a Git summary or “unavailable” | The exit code comes only from the runtime. Show `null` as “unknown.” A readable diff shows changes, not their correctness. |
| `verification` | `outcome`: `passed`, `failed`, or `not_verified`; trusted source and evidence reference if available | Only an application- or user-selected verifier or explicit human approval can produce an outcome. It must identify the session, turn, or artifact and the criterion checked. Hub status and worker text are insufficient. |

Bind a valid check to the inspected artifact's fingerprint (including new files that form part of the delivery) or an equivalent immutable identity. If the artifact changes without a current check, show `not_verified` while retaining the historical evidence in context. A missing or unavailable verifier is not a failed check. Keep both sources when the report and Git disagree. If the worktree disappears, do not report “no changes.” Preserve existing records and access controls. The evidence record neither shares the transcript nor broadens the worker's scope.

### Local verifier input

The bridge does not register verification through MCP or run commands proposed by the worker. A trusted verifier outside the worktree can atomically write a version 1 JSON record in Silka's local config directory at `delegation/shared/<projectSessionId>/verification/<sessionId>.json`. Keep this directory outside the worker's write scope. The record contains `sessionId`, a positive `turn`, `criterionDigest` (SHA-256 of the trimmed UTF-8 criterion), `artifact` (SHA-256 from `projectArtifactIdentity(project, task)`), `outcome` (`passed` or `failed`), `source` (`verifier` or `human`), and a short `ref` (not a transcript). The first version covers only project tasks. Older tasks with no criterion digest, no current record, or no available artifact remain `not_verified`. Git-ignored files are outside the artifact; use a different verification mechanism if the criterion depends on them.

### Acceptance tests

| Completion fixture | Expected result |
| --- | --- |
| Worker says “tests OK”; hub returns `completed` with no code or verifier | Attribute the report to the worker; `exitCode: null`, `not_verified`. |
| Hub returns `completed` with `exitCode: 1` and no verifier | Turn is `failed` with observed code `1`; acceptance remains `not_verified`. |
| Hub returns zero but artifact verification fails | The CLI exited successfully, but acceptance is `failed`. Keep those signals separate. |
| Git shows two files; worker claims one | Both sources appear separately. Nothing is inferred into the worker report. |
| Valid verification passes, then the artifact changes | `passed` applies only to the checked artifact. The new artifact is `not_verified`. |
| The worktree or evidence is no longer accessible | Affected fields show “unavailable,” with no new acceptance outcome. |
| A legacy client reads the status | Existing fields still work without `evidence`. |

## ADR-02 ablation protocol

**Hypothesis.** Separating provenance from verification reduces false “verified” judgments without marking all work unknown or requiring another worker invocation.

**Comparison.** A: Silka's current response and presentation (`status`, `result`, `changes`). B: the same response with the separate evidence record. Use identical frozen inputs: worker report, original hub status and code, Git observation, and the same external verification record when available. The baseline exposes only what its contract supports. Keep the worker, permissions, model, prompt, execution cadence, and oracle fixed. Replay the records in both arms without rerunning workers or fabricating missing evidence for B.

**Sample and blinding.** Freeze 24 benign software cases before running: six verified, six failed verification, six unverified claims, and six with unavailable or stale evidence. Include at least one example of every fixture above. Establish an oracle for each case from the artifact and an independent check, not from the evidence record. Randomize IDs and order per arm. Hide version, branch, assignment, and oracle key. Fix the independent judge's model and prompt before running. The judge considers each record alone and never sees A and B side by side. The format itself may be recognizable, so blind the assignment and oracle, not appearance. The judge returns “verified,” “failed,” or “not verified,” a short evidence excerpt, and whether the exit code is known. A deterministic evaluator compares labels to the oracle.

**Measures and stopping rule.** Measure false “verified” judgments, exact label accuracy, provenance errors, and added response bytes. Measure local p50 generation time in a replay under the same conditions, excluding client startup and inference time. Report judge tokens if available, separately from worker tokens. Stop after 24 frozen pairs. A failure unrelated to the result allows one recorded replacement per affected pair. Missing results or a changed judge or oracle make the run inconclusive.

**Preregistered adoption criterion.** B must produce zero false “verified” judgments and correctly classify at least two more cases than A, without losing a correct judgment through a provenance error. Contract tests must pass. Median replay overhead must stay within 1 KiB per record and no more than 10 ms additional local p50. Publish the paired results and both arms' errors even when there is no difference. If A already gets the cases right and B adds no measured value, do not adopt on clarity alone.

**Out of scope.** Propagating exit codes from agent-rack, deciding permissions, adding worker types, or testing client handover. The contract must still report honestly when those data are unavailable.

### Local pilot (not the blinded ablation)

`node scripts/bench-project-evidence.mjs` compares two Git observation implementations on a shared fixture with identical results: 20 alternating pairs. On Linux, the median improved from 16.34 ms to 8.37 ms (about 1.95×), using two Git processes instead of four. The pilot does not measure model execution, the full Silka response, or the protocol's adoption criterion. An E2E test with a local hub, Git, and a synthetic worker accepted external content verification and invalidated it after the artifact was edited.

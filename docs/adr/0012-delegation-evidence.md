# ADR-0012: Separate reported, observed, and verified evidence

> Formerly ADR-02 (ADR-02-delegation-evidence.md).

**Status:** Candidate implementation. Deterministic tests cover the contract; the independent-judge ablation is still pending.

## Judgment

Status separates what the worker reports, what the coordinator observes
(hub status, runtime `exitCode` or `null`, Git changes), and what a trusted
acceptance check verifies. `completed` is session lifecycle, not a pass, and
not proof of a successful CLI exit when no exit code is provided.

A valid check is bound to the inspected artifact's fingerprint; once the
artifact changes, the new artifact is `not_verified` (historical evidence is
kept). Missing/unavailable verification is `not_verified`, never `failed` or
`passed`. Commands proposed by the worker are never run as its own verifier.

Rejected: treating every `completed` as a pass, storing whole transcripts as
evidence, and auto-running worker-supplied commands.

Pointer: `src/silka/delegation.mjs`, `test/delegation-evidence.test.mjs`.

## Operator verification for shared projects

After the worker stops, run `silka verify <projectId> <sessionId> <full-commit> <test-file>...`
against the running hub. Specify tracked Node test files relative to the repository
root using forward slashes. Choose these files independently of the worker.
For example, supply `test/acceptance.test.mjs` as the last argument.
The first version supports self-contained Node tests. It installs no dependencies.
A temporary clone separates checkout files only. Tests execute with the operator's
OS permissions. Use a separate account or sandbox for untrusted code.

Each named file must run to its end and have a passing test. A process that exits
early gives not_run. So does a writing turn that committed nothing. The whole check has
two minutes. `--minutes <1-60>` gives slow tests more, and one that runs out of time is
not_run with the reason `timeout`: nobody can tell a slow test from a busy machine. It names the
test that had not ended, and an ensemble is told (ADR-0035). Review changes
to the named files manually. Imported helpers and configuration are outside that
check. Add `--protect <path>` (a file or directory, repeatable) to treat them like
the named files. A link or submodule is refused there, because Git would not show
a change behind it. Otherwise the record lists changed files that look like test
support or tooling under `unreviewed`: it informs and does not change the outcome.
The record also keeps the command, exit code, tests run, times and the hash of the
runner output. The CLI records passed, failed, not_run or stale.
Only passed exits zero. The existing reader treats unavailable or stale evidence
as not_verified. The latest attempt replaces the previous result, with individual
records under the project's verification/attempts directory. A new turn, different
criterion or changed artifact invalidates a pass. No worker MCP tool writes it.

A mission without a verification waits in `waiting-verification`. Only a failed
check uses a retry or ends in `needs-correction`. A pass outlives the hub's memory
of the session and a worktree removed after the merge. A worktree that still exists
must hold the verified artifact, and the pass must cover the turn of the receipt.

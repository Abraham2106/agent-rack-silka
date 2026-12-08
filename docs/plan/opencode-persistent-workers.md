# OpenCode workers in Persistent Runs

Status: proposed. This document does not enable OpenCode in project delegation.

## Reproduced gap

Catarina's test PR delivered a setup notice to Dot, and the notice resolved to the project's stored setup event. The next step differs from starting OpenCode through the general Silka bridge: `silka_delegate` with `projectSessionId` and `runId` currently selects a Codex transport that can enforce the requested access. The standalone OpenCode launch does not reserve the follow-up in that run. Configuring an OpenCode model or observing the setup chat does not fix either gap.

## Proposed change

- Keep the existing project delegation call. Add an optional worker harness selection (e.g. `harness: "opencode"`); omission keeps existing routing. An explicit selection must either launch that harness or return an actionable unsupported error. Never fall back to another provider for an explicit selection.
- Select an OpenCode worker capability from trusted local configuration. Only advertise access modes that the host can enforce. Before enabling it, demonstrate that the chosen enforcement covers both initial and resumed turns, including subprocesses, plugins, and tool access. A Git worktree or OpenCode's plan agent alone is not proof of containment.
- Use the existing delegation ledger, pinned commit, worktree creation and follow-up reservation. The OpenCode shim must start a fresh worker; never attach to the OpenCode setup conversation. Preserve the runtime's worker identity across reconnects.
- Reuse the same receipt and notification flow. A terminal status must be tied to the exact worker and turn reserved in the run before the existing watcher emits a completion marker. If the underlying transport cannot confirm a terminal outcome, report it as unverified rather than issuing a success receipt. Keep the PR comment to the existing marker and event ID.

## Acceptance

1. Synthetic: the same project/run/idempotency key launched twice across reconnect yields one OpenCode worker, one worktree from the pinned commit and one terminal receipt for its exact turn. Reusing a key with a different harness or task must not launch or silently reuse a different job.
2. Negative: unsupported OpenCode containment fails before task creation. Wrong project, run, worker or turn IDs cannot generate a receipt. Codex routing and existing access modes still work.
3. Live on a supported host: an authorized setup agent emits a real setup notice, Dot delegates a small read-only task to a fresh OpenCode worker through Silka, and the watcher sends exactly one completion notice to the agreed PR. Confirm delivery and match the notice to the local receipt. Check that the original checkout and setup chat remain unchanged. Keep the live run separate from the synthetic suite.

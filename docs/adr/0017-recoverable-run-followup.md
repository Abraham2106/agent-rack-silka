# ADR-0017: Recover follow-up without relaunching the worker

> Formerly ADR-07 (ADR-07-recoverable-run-followup.md).

Status: proposed.

## Decision

Persist a small follow-up entry beside the run, keyed by the existing
idempotency key, reusing the Rack/OpenCode observers and GitHub delivery
state/marker. Recovery resolves that key in the ledger without calling
create; unconfirmed sessions stay unresolved. Record the terminal outcome
before notifying; verify uncertain publications by their authored comment.

Rejected: a second copy of the task prompt, a broker, and model polling.

## Setup

Set `persistentRuns: true` and `runCompletion: {projectSessionId, repo, pr}`
in the private MCP profile. Run `silka project watch-runs --config <profile>`
once per host (or `--once` for an external supervisor). A run-scoped
`silka_delegate` registers the Rack first turn; `silka_run_follow` explicitly
registers an OpenCode user message. Changing the profile never redirects an
already-queued delivery to a new PR, and no GitHub requests are made while a
turn is pending.

`silka_run_setup({projectSessionId})` idempotently records one setup run and
notice; `silka_run_find_setup` reads that binding without creating anything or
contacting GitHub. The public marker carries only the event ID — it is not an
execution receipt or proof that Dot is listening.

Pointer: `src/silka/run-followup.mjs`, `test/run-followup.test.mjs`.

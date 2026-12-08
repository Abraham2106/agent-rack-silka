# ADR-07: Recover follow-up without relaunching the worker

Status: proposed.

## Decision
Persist a small follow-up entry beside the run, use the existing Rack/OpenCode observers, and reuse the existing GitHub delivery state and marker. One opt-in driver reads follow-ups for its explicitly configured project and destination. Do not store a second copy of the task prompt, add a broker, or ask the model to poll for results.

## Spec
A Rack delegation with a run ID records the follow-up before launch, keyed by the existing idempotency key. Recovery resolves that key in the existing delegation ledger without calling create. If the ledger cannot confirm a session, keep the follow-up unresolved. An already-open OpenCode session is registered explicitly with its exact user message ID. The private profile authorizes the project, PR and delivery-state location. These must not be selected from worker text. Rack outside Runs is unchanged.

The driver may run once or stay alive. A restart uses the same run and delivery identities; a terminal outcome visible in the runtime is recorded before notification. For an uncertain publication, verify the corresponding authored comment; do not post blindly.

## Verification and ablation protocol
Compare the existing manual watcher per turn with the registered follow-up, on the same tasks. Interrupt once before turn end and once with an ambiguous response after publication. Check duplicate launches, duplicate comments, preserved event identity and required manual setup. Exercise Rack/Codex and real OpenCode where available; label fixtures and live runs separately. Do not infer task quality from a successful execution receipt.

## Setup
Set `persistentRuns: true` and `runCompletion: {projectSessionId, repo, pr}` in the private MCP profile. Run `silka project watch-runs --config <profile>` once per host (or `--once` for an external supervisor). A run-scoped `silka_delegate` registers the Rack first turn; `silka_run_follow` explicitly registers an OpenCode user message if OpenCode observation is enabled. Clearing or changing the profile does not move an existing delivery to a new PR. No GitHub requests are made while a turn is pending. Reusing a legacy delegation key does not silently adopt an earlier delegation; the ledger must carry the matching follow-up identity.

## Setup discovery
After a connector checks project authorization and reaches the local hub,
`silka_run_setup({projectSessionId})` records one setup run and one system
notice in the same transaction. Repeated calls, including from another
authorized connector, return the same run and event. `silka_run_find_setup`
reads the binding without creating anything or contacting GitHub. It can be
used even if the ready notice was never published.

If the project has a private, opted-in message-wake target, setup queues the
event for the existing watcher. A target set later can queue an unsent setup
event, but changing targets never redirects an event that was already queued.
The public marker includes only the event ID. This is not an execution receipt,
a test of provider credentials or proof that Dot is listening.

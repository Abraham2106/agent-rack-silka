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

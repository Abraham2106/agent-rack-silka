# ADR-08: A real two-wake product pilot, not another harness

Status: proposed. Depends on recoverable follow-up.

## Decision and spec
Use one product brief and one real worker; Dot is the integrator. A worker question and the later delivery are distinct events. A wake only carries an opaque ID. A question is not authorization and an execution receipt is not product verification. Dot decides how to investigate, code and review. Do not publish or deploy the pilot.

## Acceptance and ablation protocol
Use the same brief and worker for manual reactivation vs. event delivery. With no new user message, record a question → Dot decision and a later delivery → independent review/integration. Evidence includes worktree identities, Dot's own diff, the worker diff, verified build and preview, and preserved state on reconnect. Measure manual interventions and time instead of assuming a productivity gain. Label incomplete, synthetic or unverified runs as such; do not merge the pilot as complete on those alone.

## Change under test
The private `runCompletion` profile may opt into `wakeOnMessages: true`. An already supported `silka_run_send` addressed to `dot` then records a delivery alongside the authorized message. Unaddressed notes and messages to other participants do not wake. A message uses `silka:message <eventId>`; a terminal runtime receipt still uses `silka:completed <eventId>`. The receiver resolves the ID locally and chooses its action; the transport never sees the question. This does not add a model-facing tool, mandatory form, or polling loop to the worker. The optional host driver and existing receipt/notification mechanics are shared.

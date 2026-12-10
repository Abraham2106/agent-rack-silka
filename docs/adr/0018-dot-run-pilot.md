# ADR-0018: A real two-wake product pilot, not another harness

> Formerly ADR-08 (ADR-08-dot-run-pilot.md).

Status: proposed. Depends on ADR-0017 (recoverable follow-up).

## Decision

Use one product brief and one real worker; Dot is the integrator. A worker
question and the later delivery are distinct events, and a wake carries only
an opaque ID. A question is not authorization and an execution receipt is not
product verification. Do not publish or deploy the pilot.

Rejected: building another harness, and merging the pilot as complete on
synthetic, incomplete, or unverified runs.

Acceptance: compare manual reactivation vs. event delivery on the same brief
and worker; measure manual interventions and time. The opt-in change under
test is `wakeOnMessages: true` with messages addressed to `dot` (marker
`silka:message <eventId>`), reusing ADR-0017 delivery mechanics.

Pointer: `test/run-followup.test.mjs`.

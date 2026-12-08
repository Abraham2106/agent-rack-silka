# ADR-05: Persistent Runs v2 protocol

**Status:** Proposed architecture. The implementation notes at the end describe the initial release.

**Scope:** An explicitly opened run for an authorized project, a durable inbox for free-text messages, and evidence recorded by the host. GitHub delivery is optional. Opening a run does not start a worker or subscribe Dot to events.

## Why

- **A late receipt is still for the original attempt.** In Catarina, a test without PostgreSQL exited successfully; that did not verify the full saga. Even when the receipt arrives late, bind it to that exact attempt and turn, not the latest turn by timestamp.
- **A shared PR carries unrelated events.** During the trial, a Vercel comment arrived on the same channel. Validate the authorized target, expected author, marker, and event identity before accessing evidence or acting. Comment text does not grant authority.
- **Delivery and receipt are different outcomes.** The native activator trial used a synthetic worker. The earlier manual relay proved that a GitHub comment could wake Dot in that trial. Neither established an end-to-end wake from a real worker using this version.

## Decision

Silka keeps the details. Give the model free text, an event ID, and a short receipt that names the scope. Read additional evidence only when needed. Runs depends on the Rack observation contract, not the other way around. Ordinary delegation does not open the Runs store, call GitHub, or wait for Dot.

| Component | Responsibility |
|---|---|
| Agent Rack | Reports session, turn, and observed execution identity. |
| Persistent Runs | Stores project and run identity, messages, attempt bindings, receipts, and read cursors. |
| Host observer | Binds observed terminal execution to the exact attempt. A participant message is not a runtime receipt. |
| Optional activator | Publishes an existing event ID to an authorized destination. It does not publish the receipt or create another identity. |
| Dot and other clients | Read the evidence, reply, and decide what to do. Client identity and project authorization determine access, not names in messages. |

## The minimum contract

1. **Explicit identity.** Create a run in the authorized project. IDs are opaque and do not grant access. Do not adopt historical sessions implicitly.
2. **Read and write.** `silka_run_inbox({runId, after?, limit?})` returns `items`, `nextCursor`, and `hasMore`. `silka_run_send({runId, text, to?, replyTo?})` stores free text under the authenticated participant and validates any reply or recipient. `silka_run_evidence({eventId, detail?})` returns `found`, `pending`, or `unavailable` and only the authorized projection. Unknown and unauthorized IDs are indistinguishable. A cursor records a read position, not acknowledgment or completion.
3. **Observe before recording.** Bind project → run → attempt → session and turn through the host. Do not guess from times, paths, names, or the latest turn. If identity or evidence is missing, keep the attempt unobserved. Distinguish completion, cancellation, and error from unknown state. Verification of the requested result is separate from execution; use `not_verified` if no independent verification exists.
4. **Retry identity stays out of the prompt.** If the client can retain metadata, use a stable operation ID scoped by project, run, authenticated actor, and operation. Replaying with a different payload conflicts. JSON-RPC `id` correlates responses within a connection; it is not a persistent retry key. Do not automatically replay ambiguous writes when the client does not retain operation metadata.
5. **Optional delivery.** Persist the event and delivery intent before posting. Retry with the same ID and destination, reconciling an ambiguous response against the exact marker and expected author. If acceptance cannot be established, stop automatic publication. Local evidence remains available. This does not promise exactly-once remote delivery or prove that Dot woke.

## Critique and validation

- **Parnas:** Keep storage details out of tool schemas. The short receipt still needs to give enough scope to avoid guessing.
- **Brooks:** Do not impose a planner, DAG, acknowledgment ritual, or a new turn per message. One inbox read can return several pending items.
- **FreeHand and the Bitter Lesson:** Give models a few reusable operations: read, respond, resolve evidence, and resume. Authenticate and isolate in the host. Measure any extra structure against a minimal version using the same model, tasks, tools, and permissions. Compare actual tokens, calls, wall time, verified quality, and mistakes.
- **Dot:** Resume when an authorized event warrants work or a useful update. A signal indicates that evidence may be available; it does not confer permission to execute new work. Manual resumption still works without GitHub.

Test cross-project access, participant receipt spoofing, unrelated comments, wrong recipients, concurrent writes, and out-of-order receipts for two turns of one session. Test reconnect with the same cursor and verify repeat writes with the same operation ID, including a conflicting payload. For a real wake, record the persisted event, published comment, triggered turn, evidence lookup, and resulting action separately.

Deferred: a generic verifier, multihost coordination, default automation, exporting histories, and guarantees about latency, delivery, or token savings.

## Initial release

Add `"persistentRuns": true` to the authorized connector’s local profile outside Git. The default connector does not expose the extra tools. Open with `silka_run_open({projectSessionId})`, use ordinary delegation to start a delegated turn, and register observation of the exact turn through `silka_run_observe`. A receipt belongs to that attempt; it does not close the whole run.

For optional GitHub delivery, run `silka project watch-completion <projectSessionId> <sessionId> --config <profile> --repo <owner/name> --pr <n> --state <file> --run <runId>`. With `--run`, the marker uses the persisted receipt’s event ID. Without it, the prior [ADR-04](ADR-04-completion-activator.md) behavior remains. Dot’s listener is separate. The callback should resolve the event with `silka_run_evidence` or read the inbox from its cursor.

The MCP operation ID is `_meta["silka/operation-id"]` when supported by the client. `to` routes messages within the project; it is not a private channel. The initial store uses a lock and atomic local updates. It is for bounded local workloads, not recovery after disk loss.

Run `node scripts/e2e-delegation.mjs` for the local hub/MCP, synthetic worker, inbox reconnection, receipt binding, and mock publication. Only set `SILKA_E2E_COMPLETION_PR=owner/repo#n` for an authorized real comment. A successful post is not a verified wake.

References: [Parnas, modularization](https://doi.org/10.1145/361598.361623), [Brooks, The Mythical Man-Month](https://courses.cs.duke.edu/fall18/compsci408/readings/mythical_man_month.pdf), [FreeHand](https://microsoft.github.io/FreeHand/), [Sutton, The Bitter Lesson](https://nparikh.org/assets/pdf/sipa6545/readings/sutton-bitter-lesson.pdf), and [MCP Tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools).

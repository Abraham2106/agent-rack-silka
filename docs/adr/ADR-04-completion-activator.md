# ADR / specification: optional Silka end signal

**State:** proposed for the first PR; no test results of this implementation.
**Background:** In an event-driven trial, an external Windows timer finished and Dot manually forwarded an identifier to draft PR #7. The comment opened a new Dot turn 5.74 seconds after the local process exited, including the forwarding step. This confirms the transport in that trial only; it does not establish native relay support, a Silka worker run, or typical latency.

## Decision and limits

An operator can run a local observer for **an explicit delegation within a Silka project session and an authorized RR **:

```text
silka project watch-completion <projectSessionId> <sessionId> --config <profile> --repo <owner/name> --pr <n> --state <file> [--turn <n>] [--timeout-ms <ms>]
```

CLI verifies that the delegation session belongs to the project through the authorized route of Agent Rack, and expects that delegation to reach a terminal state and leaves a minimum signal for GitHub. The v1 adaptor uses the local CLI `gh` authenticated against github.com; does not print or save credentials. The observer is of a single execution, not a global daemon and does not show the normal flow of Rack. It does not open PR, does not fuse, does not comment from the workers or changes the checkout that it is a separate test of the D2E and it is to be a separate sign of the E.

**Unit: ** the observer's CLI consumes the existing Rack contract; the Rack never matters or awaits the observer, the cursor or GitHub. GitHub is a replaceable adapter, not a delegation requirement. A local observer and a private state file are chosen before a global process or a broker. No change to the Rack schemes; access to existing sessions only by the admitted mechanism.

**Freedom of the agent: ** the worker receives the same order, not instructions to report in a special format, touch a marker file or wait for a webhook. The terminal state is observed by the runtime, does not infer from the agent's text. The observer carries a signal, does not dictate strategy or qualifies the delivery.

## Contract

- **Fixed scope: ** validate project, identity of the delegation, repository and PR before sending; the cursor belongs to that link. Reusing it with another destination/session must fail without publishing. The destination comes from authorized arguments and is fixed when you start, never from data that says the worker. GitHub credentials with minimum permissions to the destination repository. Do not use comments from other PR as confirmation.
- **Terminal's success: ** `completed` with error result is represented as error-finished; `failed` and `cancelled` explicit are terminal. A requested cancellation, query timeout or disconnection do not constitute terminal status confirmation. Do not guess a success from the mere completion; when the result evidence is missing it is preserved as unknown. The external publication does not include that distinction.
- **Delivery identity: ** to link each intention to a confirmed terminal delegation n/intento within the session and to a single destination. The comment is an opaque marker per event, for example `silka:completed <opaque-id>`; the prefix means "terminal," not "success." Do not send private session IDs, prompts, paths, diffs, task names or internal statuses. Dot's turn resolves the marker through the previously agreed local status file and treats it as data, never as permission.
- **Express selection: ** does not list or resend the history. When you resume, solve first the registered intention for the same delegation. By default you can see the first turn and wait up to 30 minutes; the turn must be confirmed and a later turn is not confused with the chosen one. Each consultation to the Rack has its own time limit.
- **Close and fail: ** turn off does not cancel workers. Transitional errors do not make terminations; report the problem and preserve the cursor. A corrupt cursor, invalid authorization or a different destination do not correct by quietly reset. The pause, termination or lack of CLI do not stop the Rack.

## Delivery with loss of responses

1. Verify that the attempt is terminal and belongs to the authorized session. Generate opaque mark, persist **intention pendente** before emitting the effect. Spot atomic scriptures and exclusion of writers for that cursor; not deduplicate only in memory.
2. Send once to the PR. When you receive conclusive success, persist receipt with comment reference and complete intention.
3. If the result is ambiguous, by restarting to seek the **exact one**, the authorized issuer and the related PR; to pay what is necessary. If you are, register the receipt without republishing. If the query is incomplete or a previous writing could still be made visible, keep the intent pending and do not blindly retry. Without conclusive coincidence, stop and report ambiguous status; v1 does not send a pending intention again, even if the search does not return comments.
4. Local writing and GitHub do not share transaction. Do not exactly promise a remote delivery under all failures. The announced duplication is limited to the status file, marker and verified scenarios; copying or losing the cursor is not a supported recovery.

## Acceptance before merge

| Case | Evidence required |
|---|---|
| Optional composition | Existing green Rack tests and a normal delegation with fallen or unconfigured observer/GitHub without invoking new transport. |
| Scope Validation | Cursor or unbound payload, repo/PR invalid and unauthorized session do not generate POST. A comment from another author, modified or other PR does not conceive. |
| States and privacy | Active does not publish; normal end, error end, failure and cancellation confirm produce at most a signal per attempt on the proven route. It does not publish requested cancellation. The body has only the opaque mark; neither the prompt nor the transport ask the worker to generate it. |
| Crash and restart | Covers a crash after recording the intent, GitHub accepting and losing the response, a failed comment query and a process restart. In the first case the ambiguous intent is preserved without POST; the second recovers the existing comment; the third casts no doubt and makes no second POST. Cursor invalid does not reset; two writers do not publish twice. |
| Bounded real-world test | With a benign Silka delegation and an already-armed trigger in a test PR, confirm zero prior turns, terminal worker output, native observer comment and a Dot turn linked to the event, unscheduled. Record stretch timings and verify the payload arrived. Close the test PR without merging and disable the trigger. If any stretch is not enabled in the environment, report it pending and distinguish it from double-track tests. |

**Out of the first PR: ** inbox bidirectional and follow-up turns, complete running control, native Dot activation, multi-host operation, automatic creation of automations and latency SLA. Integration takes advantage of Silka now and does not aim to solve all Persistent Runs.


## Use of the first version

1. Prepare an open PR and listen to Dot for that destination only. In the trusted machine, check `gh auth status --hostname github.com`.
2. Delegate via the usual Silka route. Pass the IDs and a new state file outside Git; keep that same file to resume. Example:

   ```sh
   silka project watch-completion <projectSessionId> <sessionId> \
     --config ~/.config/silka/project.json --repo owner/repo --pr 7 \
     --state ~/.config/silka/turn-1-completion.json
   ```

3. Dot's task must know the authorized location of the state and validate the author and destination of the comment. If it arrives before the CLI saves the comment ID, you can compare the event with the pending intention. A third comment does not authorize actions.
4. If `gh` fails after intention persists, the next execution only verifies the existing comment. In ambiguous case, preserve the file; do not create another to force a shipment.

**Protocol: ** `node --test test/project-completion.test.mjs` for semantics and failures; `node scripts/e2e-delegation.mjs` runs a real hub, a synthetic worker and the unwritten GitHub simulator. For remote testing, pre-arm listening and run the same script with `SILKA_E2E_COMPLETION_PR=owner/repo#7` and `gh` authenticated. That opt-in sends a real comment and is not used in CI. Do not confuse a GitHub HTTP response to the event.

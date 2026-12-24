# agent-protocol Specification

## Purpose
An open, minimal, versioned agent-to-agent protocol as an executable
contract in code (`src/silka/a2a-protocol.mjs`): typed message schemas over
the existing run journal, which is the only durable log and the only
transport in this slice — no network service, no second bus. Agents
discover each other, delegate tasks, negotiate, and share results with
at-least-once, idempotent delivery over one shared journal. The invariants
below are exercised in `test/a2a-protocol.test.mjs`.

## Requirements

### Requirement: FR-AP-01 Versioned envelope with a closed kind set
The system SHALL define one versioned envelope (`protocol:'silka-a2a'`,
`version:1`, sender uuid `id`, closed `from`/`to`, `projectSessionId`,
optional `runId`/`replyTo`/`expiresAt`, bounded `payload`) and a closed
kind set: `discover`, `delegate`, `accept`, `reject`, `result`,
`question`, `decision`. Unknown kinds/tags and malformed envelopes SHALL
fail `E_INPUT`; versions above 1 SHALL fail `E_VERSION`. Every refusal
SHALL happen before any write.

#### Scenario: Version and kind refusal leave the store untouched (a2a-protocol.test.mjs, T5)
- **WHEN** a message with version 99 is sent, an unknown kind is sent, a wrong protocol tag is sent, and a result carries an artifact body or a delegate carries an unknown payload key
- **THEN** each fails typed (`E_VERSION` for the future version, `E_INPUT` otherwise) and the store file bytes are unchanged

### Requirement: FR-AP-02 Presence-backed discovery with derived capabilities
The system SHALL discover participants from multiplayer presence
(`listPresence`, TTL-bound, expired rows pruned) and SHALL report each
live participant's freshness plus derived capabilities: per-run grants
first, then legacy-owner (no grants), then the declared presence role,
then a viewer baseline — each row naming its capability source. Presence
meta is a closed `{clientName?,cursor?}` bag, so capabilities SHALL NOT
be self-attested through meta in this slice.

#### Scenario: Fresh participants with grant-derived capabilities, expired excluded (a2a-protocol.test.mjs, T1)
- **WHEN** two participants heartbeat with grants in force and a third's presence expires past the TTL, then discovery runs
- **THEN** only the fresh participants are returned, the owner's capabilities include grant actions the editor's do not, and every row reports age/freshness

### Requirement: FR-AP-03 At-least-once delivery with caller-held cursors and idempotent send
The system SHALL deliver messages by appending encoded envelopes to the run
journal through the existing `send`/`once` machinery with operation-id
equal to the message id, so redelivery lands once. The receive side SHALL
be a mailbox view over inbox polling filtered by recipient or broadcast;
cursors SHALL be caller state, never stored server-side as read receipts,
so an older cursor replays (at-least-once) and consumers dedupe by id.

#### Scenario: Duplicate delivery collapses by message id (a2a-protocol.test.mjs, T4)
- **WHEN** the same envelope is sent twice and a mailbox is re-polled from a stale cursor
- **THEN** the journal holds one event for the message id, the replayed send reports the same event id, and `dedupeById` collapses the replayed mailbox views to one copy

### Requirement: FR-AP-04 Negotiation: no work before accept, one-time answers, expiry
A `delegate` offer SHALL create no reservation and no worker. `accept`
SHALL execute it through the existing delegation path (reservation first,
exactly one launch); `reject` SHALL close it having launched nothing.
Answers SHALL be one-time claims keyed by offer id: replay returns the
recorded result, conflict fails `E_CONFLICT`, expired acceptance fails
typed with zero dispatch, and an exhausted budget refuses dispatch.

#### Scenario: Offer, accept, execute once (a2a-protocol.test.mjs, T2/T4)
- **WHEN** an offer is sent, then accepted, then accepted again
- **THEN** no worker or reservation exists before acceptance, exactly one delegation launches on acceptance, the replay returns the same session with no new launch, and a later reject conflicts

#### Scenario: Reject and expiry never launch (a2a-protocol.test.mjs, T3)
- **WHEN** an offer is rejected (then acceptance is attempted) and another offer is accepted after its `expiresAt`
- **THEN** the rejected offer never launches and its acceptance conflicts, and the expired acceptance fails typed with no accept message recorded and no dispatch

### Requirement: FR-AP-05 Results reference receipts only; secrecy by closed schemas
A `result` message SHALL reference a runtime receipt eventId only, under a
closed payload schema (`receiptEventId`, optional `status`/`summary`); the
receiver SHALL resolve evidence through the existing `evidence()` read.
Artifact bodies and unknown payload keys on any kind SHALL be refused
`E_INPUT` (the closed-schema convention of sync packets and the tool
contract), and free text SHALL be redacted (`redactSecrets`) before
encoding so secret-shaped values never reach the journal.

#### Scenario: Result resolves evidence by reference, bodies refused, secrets redacted (a2a-protocol.test.mjs, T2/T5)
- **WHEN** a result is sent for a completed receipt, a result carrying an artifact-body field is attempted, and a summary containing a secret-shaped token is sent
- **THEN** the receiver resolves the receipt evidence by id, the body-carrying message is refused with zero writes, and the stored journal text contains the redaction marker instead of the secret

### Requirement: FR-AP-06 Cross-node negotiation over run-sync packets
The system SHALL move A2A messages between nodes only as part of run-sync
journal packets (single writer by epoch): an offer exported from node A
and imported on node B becomes acceptable there after failover, its accept
launches exactly one worker corpus-wide, and its result receipt reconciles
on A after import back — with no second transport introduced.

#### Scenario: Offer on A, accept and result on B, reconcile on A (a2a-protocol.test.mjs, T6)
- **WHEN** an offer on node A is exported/imported to node B, failed over, accepted and executed there, and the result packet is imported back to A
- **THEN** exactly one worker launches in total, A receives the result message, and the referenced receipt evidence resolves as found on A

### Requirement: FR-AP-07 Question/decision wrap the dot and replyWorker flows
A `question` message SHALL ride the existing `to:'dot'` wake queue so the
coordinator is woken exactly as for a plain participant send. A `decision`
message SHALL reference the question's journal eventId (the id
`replyWorker` consumes) and its answer eventId, keeping delivery, receipt
and verification distinct.

#### Scenario: Question queues to dot, decision references both events (a2a-protocol.test.mjs, T2b)
- **WHEN** a question is sent and a decision is sent referencing the question and answer journal events
- **THEN** a dot follow-up is queued for the question event and the worker mailbox receives the decision with both references intact

### Requirement: FR-AP-08 A bounded poll loses nothing and a message id names one content
A returned cursor SHALL NOT pass an addressed message the poll did not
return, whatever the limit. Sending a message id again with the same
content SHALL return the stored message; with other content it SHALL fail
`E_CONFLICT` with zero writes.

#### Scenario: A bounded poll loses nothing (a2a-protocol.test.mjs, T4b)
- **WHEN** messages for two recipients are interleaved and one recipient follows the returned cursor with limits smaller and larger than a page
- **THEN** every message addressed to it is delivered once and in order

#### Scenario: Reused id with other content (a2a-protocol.test.mjs, T4c)
- **WHEN** a message id already in the journal is sent with another text or recipient, and then again with its original content
- **THEN** the changed sends fail `E_CONFLICT` with the store bytes unchanged, and the retry returns the stored envelope and event id

### Requirement: FR-AP-09 An accept recorded without a launch can be resumed
An accept recorded without a launched session SHALL be resumable by the
participant that recorded it, also after the offer expires, launching at
most once. For anyone else it SHALL only be reported.

#### Scenario: Crash between accept and launch (a2a-protocol.test.mjs, T4d)
- **WHEN** the launch fails after the accept is journaled, another participant accepts the same broadcast offer, and the accepter retries once the offer has expired
- **THEN** the other participant launches nothing, the retry launches exactly one worker, later retries return its session, and the journal holds one accept

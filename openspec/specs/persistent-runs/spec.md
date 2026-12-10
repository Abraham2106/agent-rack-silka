# persistent-runs Specification

## Purpose
Persistent mission runs: durable, replayable execution over a checkpoint
sequence. Delegation, runtime receipts, publication, coordinator decisions
and verification are separate effects over durable state, each recorded
exactly once and recoverable by a fresh instance from the journals alone.
The invariants below are checked as seeded properties and named fault
injections in `test/run-invariants.test.mjs` and
`test/run-fault-injection.test.mjs`.

## Requirements

### Requirement: FR-PR-01 At most one effect per checkpoint (Invariant 1)
The system SHALL produce, per checkpoint and per runtime receipt, at most
one delegation, one publication and one accepted decision, under any
interleaving of delegation, observation, publication, decision acceptance,
supervisor passes and supervisor recreation (including duplicates and
replays with changed order).

#### Scenario: Randomized interleavings never duplicate an effect (run-invariants.test.mjs, P1)
- **WHEN** 200 seeded interleavings of delegate/observe/publish/accept/pass/recreate run over 2-3 checkpoint missions against a counting fake publisher and hub
- **THEN** delegations per checkpoint, publications per receipt and accepted decisions per receipt are each exactly one

#### Scenario: Kill between receipt and publish (run-fault-injection.test.mjs, F1)
- **WHEN** every in-memory supervisor and run-store handle is dropped after a receipt is durable but before publication, then fresh instances publish — with the same state file and with different state files through the shared GitHub publisher claim
- **THEN** exactly one POST occurs for that receipt and both recreated watchers resolve sent with the same comment id

### Requirement: FR-PR-02 At least one durable record per terminal turn (Invariant 2)
The system SHALL persist exactly one runtime receipt event in the run inbox for a `(run, session, turn)` once the worker turn is terminal, and SHALL return the same receipt event id on any replayed observation. A reported `completed` status with a known nonzero exit code SHALL be receipted as `failed`; an unknown exit code SHALL stay `terminal_unknown`.

#### Scenario: Terminal turn leaves one receipt and replay is stable (run-invariants.test.mjs, P2)
- **WHEN** random terminal statuses and exit codes (zero, nonzero, missing, non-integer) are observed, including replays through fresh instances
- **THEN** the inbox holds exactly one receipt for the turn, replay returns the identical event id and status, and the recorded status/execution mapping matches the committed semantics

#### Scenario: Duplicate and reordered delivery keeps one record per receipt (run-fault-injection.test.mjs, F2)
- **WHEN** two receipts are delivered out of order and three times each
- **THEN** each receipt is posted once, inbox order per run is preserved and no event is lost

### Requirement: FR-PR-03 No false completion (Invariant 4)
The system SHALL never record a `completed` receipt carrying a known nonzero exit code. A `completed` receipt SHALL imply a recorded exit code of zero, or an unknown exit code with execution `terminal_unknown`. A Rack-reported `completed` claim with a known nonzero exit SHALL be receipted `failed` with that exit code recorded.

#### Scenario: Random status/exit/evidence triples never complete falsely (run-invariants.test.mjs, P4)
- **WHEN** random `(status, exitCode, evidence)` triples — including missing or malformed evidence — are fed to observation
- **THEN** no completed receipt carries a nonzero exit, every known exit code is recorded verbatim, and non-terminal observations leave no receipt

### Requirement: FR-PR-04 Delivery, receipt and verification stay distinct (Invariant 5)
The system SHALL keep publication, runtime receipt and verification as separate facts: a delivered message SHALL NOT acquire execution evidence, a receipt without an accepted decision SHALL carry no decision, and the verification state reported for a receipt SHALL stay `not_verified` unless the verification path itself ran. Publication of a completion marker SHALL only follow a durable receipt.

#### Scenario: Delivery and acceptance do not upgrade evidence (run-invariants.test.mjs, P5)
- **WHEN** random combinations of receipt, publication and coordinator acceptance are produced
- **THEN** completion markers are posted only after the receipt is durable, receipts without acceptance expose no decision, delivered participant messages stay evidence-free, and verification remains `not_verified` in all cases

#### Scenario: Slow or abandoned claimants never double-post (run-fault-injection.test.mjs, F3, M1)
- **WHEN** a claimant's POST outlasts the stale-claim window while heartbeating, or a claimant is abandoned past the stale window
- **THEN** the concurrent loser waits for the sent record or reconciles by exact marker only — one POST total — and exhaustive bounded exploration of the claim protocol finds no reachable double-post state

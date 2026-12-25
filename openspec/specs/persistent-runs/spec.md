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

### Requirement: FR-PR-05 Ephemeral presence over the one run store (multiplayer slice)
The system SHALL record presence heartbeats as TTL-bound rows (60 seconds, from the store clock) in the same run store and transaction, beside each participant's claimed identity and session actor. Reads SHALL return only non-expired rows and report foreign projects/runs unavailable; foreign heartbeat writes SHALL fail typed. The run journal remains the shared state; no second store is introduced.

#### Scenario: Heartbeat, list, expiry, provenance (multiplayer.test.mjs, T1/T7/T8)
- **WHEN** two participants heartbeat (one with meta cursor/clientName, one claiming a display id different from its session actor), the clock advances past the TTL, and a foreign project is listed/heartbeat
- **THEN** both rows list inside the TTL with meta verbatim and the differing claim recorded as self-asserted beside its actor, expired rows disappear, foreign reads report unavailable/empty, foreign writes fail `E_NOT_FOUND`, and heartbeat telemetry fires only on first-seen/expiry transitions

### Requirement: FR-PR-06 Per-run roles with a transitional legacy mode
The system SHALL enforce per-run roles (`viewer < editor < coordinator < owner`): sends/delegations require editor, acceptance/scheduler-config/variant-selection require coordinator, grant/revoke/takeover require owner, reads require none. With no grants, prior behavior SHALL hold exactly; once any grant exists, non-granted participants are viewers. The first grant seeds its grantor as owner; the last owner is not revocable.

#### Scenario: Legacy mode is a regression pin (multiplayer.test.mjs, T2)
- **WHEN** a run has no grants and a second participant sends, accepts a decision, and sets scheduler config
- **THEN** all three succeed exactly as before the slice

#### Scenario: Enforced matrix (multiplayer.test.mjs, T3)
- **WHEN** viewer/editor/coordinator/owner grants are in force and each role attempts reads, sends, accepts, config changes, and grant/revoke
- **THEN** each action succeeds or fails `E_FORBIDDEN` per the matrix, revocation returns a participant to implicit viewer, and revoking the last owner fails `E_CONFLICT`

### Requirement: FR-PR-07 CAS holder claim and takeover
The system SHALL claim the run holder (`holderId`/`holderSince`) only by CAS takeover: no holder, expired holder (past TTL, no fresh heartbeat), matching `expectedHolderId`, or holder refresh. Denied takeover writes nothing and fails `E_HELD` naming the holder; a transfer appends exactly one journal event. While live, non-holder coordinator actions fail `E_HELD`; editor sends continue.

#### Scenario: CAS, held actions, expiry (multiplayer.test.mjs, T4/T5/T6/T6b)
- **WHEN** a live holder exists and another owner takes over with a wrong then a correct expected holder, the former holder attempts coordinator actions, the clock passes the TTL, and two participants race a takeover
- **THEN** the wrong-expected attempt fails `E_HELD` with zero writes, the correct one transfers with one event, the former holder's coordinator actions fail held-by-<new> while its sends work, the expired claim is taken over without an expected holder, and the race yields exactly one winner and one takeover event

### Requirement: FR-PR-08 Journal snapshot and deterministic replay (time-travel slice)
The system SHALL snapshot a run as full journal prefix records with included ids, at-cursor id and a `stateHash` over a canonical run-id-independent projection, and SHALL deterministically re-derive state from prefix events (receipts, decisions, planned-last verify, pending participant events, predicted next action). Live replay SHALL be read-only and reproduce the snapshot hash; JSON snapshots SHALL replay without the store. No new store is introduced.

#### Scenario: Prefix property and replay determinism (run-snapshots.test.mjs, T1/T3)
- **WHEN** a scripted 3-checkpoint mission completes and every journal cursor is snapshotted and replayed, and one snapshot is replayed twice plus after a JSON round-trip
- **THEN** snapshot events are exactly the journal prefix, replay-at-cursor `stateHash` equals the snapshot hash, all replays yield identical step sequences, and live replay leaves the store bytes unchanged

### Requirement: FR-PR-09 Fork as an independent remapped journal copy
The system SHALL fork a run at an exact event into a new same-project run whose journal is the remapped source prefix (ids remapped, replies re-pointed, receipts copied), marked `forkedFrom`. The fork at birth SHALL hash as the source at the cursor; advancing it SHALL NOT change the source. Fork requires coordinator on the source (legacy before grants), no holder gate; grants carry, holder does not; foreign projects fail unavailable with zero writes. History stays append-only.

#### Scenario: Fork independence, corrective divergence, authorization (run-snapshots.test.mjs, T2/T5/T6)
- **WHEN** a run is forked at a decision and at a receipt, forks are advanced by delegate+receipt and by a corrective note plus corrective decision, and viewer/editor/coordinator/foreign actors attempt forks
- **THEN** the source hash and journal are unchanged, fork-of-fork provenance chains, the corrective fork's next action is delegate-next-checkpoint while the original still waits for its decision, viewer/editor forks fail `E_FORBIDDEN` and foreign forks fail unavailable with zero writes, and a coordinator fork carries the source grants

### Requirement: FR-PR-10 Ids-only state diff
The system SHALL diff two snapshots or derived states by canonical projection: common prefix length, events added on each side after divergence, same-position changed receipts and decision changes, and both state hashes. Diff output SHALL carry event ids, sources/kinds and hashes only — never event, criterion or receipt texts — and SHALL recognize a shared copied prefix across forks despite remapped event ids.

#### Scenario: Divergent forks diff exactly (run-snapshots.test.mjs, T4)
- **WHEN** two forks of one source each receipt and decide the next checkpoint differently (exit 0 vs exit 1, different criteria)
- **THEN** the diff reports the shared prefix length, exactly the two divergent event ids per side, the one changed receipt and the one decision change by hash, and no criterion or receipt text appears in the serialized diff

### Requirement: FR-PR-11 Per-run budgets, cheap-first escalation, exact-hash cache (budget slice)
The system SHALL derive per-run spend live from journal receipts (turns/wall hard, tokens reported-only and null when unreported), pause durably before new delegations when exhausted (resume on coordinator raise), escalate opt-in verify-failure retries through clamped routing attempts, and cache-hit only prior completed/exit-0 receipts by exact normalized hash (TTL/artifact guarded; failures never cached).
#### Scenario: Pause, honesty, escalation, cache (budget.test.mjs, T1–T5)
- **WHEN** turns/wall exhaust, usage is all-null vs reported, verification fails with/without retries and budget, and a normalized task repeats or expires
- **THEN** delegation stops durably with zero new creates and resumes on raise, null tokens never pause or fabricate totals, retries route cheap→next→top then terminate, and cache hits return the prior receipt while failures/expired/mismatched artifacts miss

### Requirement: FR-PR-12 Cross-node sync with a single writer (distributed-rack slice)
The system SHALL sync a run between nodes as a hash-validated packet (canonical stateHash + full-events hash): import requires exact canonical-prefix agreement (divergence refuses E_CONFLICT, zero writes), adopts state only through existing one-time claims, and advances a run only on its current writer node (`writerNodeId`/`writeEpoch` CAS; stale writers fail held-by-node). Explicit pull only; no auto-sync loop or network transport here.
#### Scenario: Node move, split-brain refusal, failover recovery (run-sync.test.mjs, T1–T6)
- **WHEN** a run is exported, imported fresh, failed over, continued, merged back, diverged on both sides, and imported twice or tampered
- **THEN** hashes/receipts/decisions match, continuation launches each checkpoint once with exactly-once publish, divergence and stale epochs refuse with zero writes, and viewers/foreign projects are refused

### Requirement: FR-PR-13 The default mission gate needs a trusted verification
Unless a mission supplies its own verifier, a checkpoint SHALL pass only on a trusted verification with outcome `passed` for the current artifact (ADR-0012). A stale or missing one SHALL keep the mission waiting for verification, without a retry and whatever artifact hash is present. Only a failed one SHALL use a retry or end the mission. Read-only views of a mission SHALL apply the same rule.

#### Scenario: Default mission gate reads the trusted verification (mission-supervisor.test.mjs)
- **WHEN** a completed checkpoint is checked by the default verifier over the real delegation status, with a trusted verification that passed, failed, names another artifact, or is absent
- **THEN** the passed one completes the mission, the failed one ends `needs-correction`, and the others report `waiting-verification` with the reason

#### Scenario: The operator verifies after the worker finished (scripts/e2e-mission.mjs)
- **WHEN** a mission with a retry left finishes its worker on a real hub and the operator runs `silka verify` later
- **THEN** the watcher waits, launches no second worker, and reports `complete` after the check passes

#### Scenario: A verified mission outlives its worktree (mission-supervisor.test.mjs, scripts/e2e-mission.mjs)
- **WHEN** the hub forgets a verified session, or its worktree is removed after the merge
- **THEN** the mission stays `complete`; a worktree that exists with other content leaves it `waiting-verification`

#### Scenario: Waiting does not spend a variant's time (swarm-variants.test.mjs, T3c)
- **WHEN** variants with a wall budget finish in time and the operator verifies one after that budget would have run out
- **THEN** the verified variant is selected, and a variant that never finished is still exhausted

#### Scenario: A hash the worker reports does not complete a mission view (rack-view.test.mjs, T1)
- **WHEN** a completed receipt carries an artifact hash but no trusted verification
- **THEN** the rack view shows `waiting-verification`, and the same receipt with a passed trusted verification shows `complete`

### Requirement: FR-PR-14 Operator verification of a committed delivery
Silka SHALL run operator-selected Node tests in a clean copy of the exact commit of a completed shared-project turn. It SHALL withhold approval if a selected or protected path changed from the project base, a file ran no tests or stopped before its end, a writing turn committed nothing, or the turn or artifact changed. The record SHALL allow an audit: command, exit code, tests run, executor, times and output hash.

#### Scenario: Only a current successful check opens the mission gate (verifier.test.mjs)
- **WHEN** the operator verifies a clean delivery and later repeats verification with a missing test
- **THEN** the first pass opens the default gate and the new attempt removes that approval while retaining its history

#### Scenario: A delivery ends the process early (node-check-runner.test.mjs)
- **WHEN** the delivered code calls `process.exit(0)` after some selected tests passed and before the rest ran
- **THEN** the outcome is `not_run`, never `passed`

#### Scenario: A check runs out of time (node-check-runner.test.mjs, verifier-record.test.mjs)
- **WHEN** the selected tests need more than the two minutes of a check, or than the minutes the operator gave
- **THEN** the outcome is `not_run` with the reason `timeout`, and the operator can repeat it with up to an hour

#### Scenario: The operator verifies a committed delivery over a live hub (scripts/e2e-ensemble.mjs)
- **WHEN** a worker commits a delivery and the operator runs `silka verify` with a missing test and then with a base test that only the delivery can satisfy
- **THEN** the completed turn and the missing test give no approval, and the second run is the first one reported as `passed`

### Requirement: FR-PR-15 Named ensembles retain identity and charter
When persistent runs and ensembles are enabled, two clients opening the same normalized name in the same authorized workspace SHALL recover one project session, root setup run and ensemble. Silka SHALL preserve the exact original request and its SHA-256 digest, reject charter replacement and only advance the project base through an explicit audited fast-forward.

#### Scenario: Concurrent open and hub restart (scripts/e2e-ensemble.mjs)
- **WHEN** two clients open the same charter, advance the pinned base and reconnect after a hub restart
- **THEN** both recover the same ensemble and root run with the original charter and the recorded base change
- **AND** a conflicting charter and a stale base update are rejected

### Requirement: FR-PR-16 Strict hub admission and shared turn budgets
An authority-enabled hub SHALL authenticate ensemble launches independently of client names, enforce the permitted project and worktree, reserve before dispatch against the entire ancestry, and audit rejected direct launches. This credential gives attribution and prevents accidents. It is not a security boundary against a process of the same operating system user, which can read the credential or edit the ledger.

#### Scenario: Competing requests and restart (scripts/e2e-ensemble.mjs, authority.test.mjs)
- **WHEN** two launches compete for one turn and the admitted worker attempts a direct launch
- **THEN** exactly one worker starts, the direct call is denied and audited, and a restart or new run grants no extra turns

#### Scenario: A launch the grant cannot allow (authority.test.mjs, hub-authority-tools.test.mjs)
- **WHEN** a policy adds a third generation, an operation reserved before expiry never launched, the ensemble is paused, or the agent cannot enforce the read-only access it was given
- **THEN** the hub refuses it without a new charge, while a worker that already started stays recoverable

### Requirement: FR-PR-17 Shared ensemble commands
The coordinator CLI and MCP SHALL use one grammar for post, search, open, claim, spawn, wait, submit and budget. The fixed prefix including its factual marker SHALL fit in 768 UTF-8 bytes.

#### Scenario: Command parity and shadow children (scripts/e2e-ensemble.mjs)
- **WHEN** the coordinator invokes each command over both transports and asks for a child board
- **THEN** equivalent operations agree, the child request is denied with a durable reason, and submit returns only a verification request identifier

### Requirement: FR-PR-18 Persistent coordinator wakes
An enabled strict hub SHALL retain a frozen journal range and a unique epoch per attempt, reserve before dispatch, require durable launch receipts and commit context, output and cursor together only after a successful current turn. An idle coordinator SHALL release its model session and ignore its own posts. A halt, a full hub or a launch that left no receipt SHALL NOT block it or be charged twice. Only one hub per configuration directory SHALL run coordinators.

#### Scenario: The host crashes between wake transitions (scripts/e2e-coordinator.mjs)
- **WHEN** the authenticated host is killed at each wake boundary, including during worker execution and after settlement
- **THEN** each range eventually commits once, no launch operation is dispatched twice and a settled decision is recoverable without another model invocation

#### Scenario: A previous epoch reports late or retries run out (ensemble-supervisor.test.mjs)
- **WHEN** an interrupted turn reports after replacement or a range exhausts its attempts
- **THEN** stale results are rejected, unhandled messages stay pending and exhaustion leaves a single needs-human event

#### Scenario: Halt and resume during a wake (ensemble-supervisor.test.mjs)
- **WHEN** the operator halts the run while a turn is active or already settled, and resumes it later
- **THEN** the session is cancelled, the same messages are delivered again without a used attempt, and a settled decision commits after the resume

#### Scenario: The hub has no free session (ensemble-supervisor.test.mjs)
- **WHEN** a wake is due while every hub session is taken, or its launch throws before leaving a receipt
- **THEN** it is deferred without a charge in the first case and retries the same reserved operation in the second

#### Scenario: The account runs out of usage (ensemble-supervisor.test.mjs, ensemble-deliveries.test.mjs)
- **WHEN** a turn ends because the account of the agent has no usage left
- **THEN** the same messages are tried again after a growing wait of at most one hour, without a used attempt, no worker starts meanwhile, and the operator can see the wait and end it

#### Scenario: The account of the workers runs out of usage (ensemble-deliveries.test.mjs)
- **WHEN** workers end because their account has no usage left and they have no clean commit
- **THEN** the coordinator is not woken, one worker tries first after a growing wait of at most one hour, and each task goes on in its own conversation, or from what it left, without counting as a new worker

#### Scenario: An ensemble works until its goal is reached (ensemble-persist.test.mjs)
- **WHEN** a grant has `persist`, and its coordinator keeps failing or asks for nothing while no commit passed every check
- **THEN** a person is told once, the hub keeps trying after growing waits, and it rests when one commit passed every check and its coordinator, who heard that verdict, says that it finished, or asks for nothing twice in a row; an exhausted or expired grant still stops it

#### Scenario: More messages than one prompt can carry (ensemble-supervisor.test.mjs)
- **WHEN** the pending messages, one single message or the charter would exceed the prompt limit
- **THEN** the rest stay pending, only the prompt copy is cut with a marker, and the stored records stay whole

#### Scenario: An answer is rejected (ensemble-supervisor.test.mjs)
- **WHEN** a turn returns prose, an unknown field or a wrong epoch
- **THEN** the reason is recorded and included in the next attempt, while one surrounding code fence or a `null` optional field is accepted

### Requirement: FR-PR-19 Coordinator shadow decisions
The hub SHALL bind a coordinator's shadow decisions to distinct messages within its current wake and persist them with the cursor. Unless the grant has `coordinator.children`, a child request SHALL be denied without dispatch. Missing scores SHALL remain unknown. Child boards requested by command SHALL be counted apart from graded decisions.

#### Scenario: Shadow requests survive replay (ensemble-supervisor.test.mjs)
- **WHEN** a turn requests independent help for one task and retains another, then restarts before commit
- **THEN** each decision records its reason and original event once, no child starts, and only independently supplied matching grades enter pass rates

### Requirement: FR-PR-20 The operator can stop and resume an ensemble
The operator SHALL be able to cancel one session, or pause an ensemble with its descendants and cancel all their sessions, without a turn and after expiry. Resuming SHALL undo only the pause of that grant and retry a blocked coordinator. Neither SHALL be offered to agents, and no run tool or role SHALL lift the pause or prevent it.

#### Scenario: Stop everything, then resume (hub-authority-tools.test.mjs, scripts/e2e-ensemble.mjs)
- **WHEN** the operator runs `silka stop --all` and later `silka resume`
- **THEN** only running sessions of that grant and its descendants are cancelled, nothing launches or is charged while paused, and the pending messages are handled after the resume

#### Scenario: Stop a foreign session (hub-authority-tools.test.mjs)
- **WHEN** `silka stop` names a session of another grant, or an empty identifier
- **THEN** it is refused and nothing is cancelled

#### Scenario: Something else touches a paused family (hub-authority-tools.test.mjs, ensemble-connector.test.mjs)
- **WHEN** a run has roles, an agent clears the halt of the run, a child was also stopped on its own, or `silka stop` arrives without an argument
- **THEN** the pause applies anyway, the hub still launches nothing, resuming the parent leaves that child stopped, and the bare command is refused

### Requirement: FR-PR-21 A coordinator asks for workers
Only for a grant that opts in, a coordinator decision MAY request workers. The hub SHALL record each request with the decision and launch it once through the delegation ledger, within the active and total limits of the grant and its shared budget, and SHALL cancel a worker past its time. It SHALL refuse to start with an agent whose writes nothing contains unless the operator accepted that risk. The coordinator SHALL launch nothing itself.

#### Scenario: The hub dies while a request launches or runs (ensemble-workers.test.mjs, scripts/e2e-workers.mjs)
- **WHEN** the hub stops before the launch, after its receipt, before the ledger names the session, or while the worker runs
- **THEN** the request has one operation, one charge and at most one process, and a lost worker is reported as interrupted

#### Scenario: A request cannot launch (ensemble-workers.test.mjs)
- **WHEN** the ensemble is paused, the hub is full, a launch leaves no receipt, or the budget no longer covers the worker and a wake to read it
- **THEN** it waits without a charge, or is retried under one reservation, or is reported to the coordinator as not started

#### Scenario: An answer asks for too much (ensemble-workers.test.mjs)
- **WHEN** a decision asks for more workers than the prompt offered, or its grant did not opt in
- **THEN** the whole answer is rejected with the reason and nothing launches

#### Scenario: The coordinator writes a long answer (ensemble-answers.test.mjs)
- **WHEN** an answer, its context, its note or a task is longer than a prompt can hold
- **THEN** the hub accepts it and stores it whole, and a worker whose prompt shows only a part is told the command that prints the rest

#### Scenario: An answer cannot be used (ensemble-answers.test.mjs)
- **WHEN** an answer breaks the format, and attempts are left
- **THEN** the next attempt receives the reason and that answer, without secrets, to correct it

#### Scenario: A worker stops without committing (ensemble-answers.test.mjs)
- **WHEN** a worker ends for any reason and its worktree has changes that are not committed
- **THEN** the hub keeps them as an unchecked commit, names it in the report and leaves the worktree as it was, so that another worker can go on from there

#### Scenario: A task waits for others (ensemble-dependencies.test.mjs)
- **WHEN** the coordinator names tasks and lists some of them in `after`
- **THEN** the hub starts the waiting task only after every named one passed a check for its current commit, tells it those commits, and lets the coordinator drop a task whose work will never pass

#### Scenario: The hub runs the checks of the operator (ensemble-checks.test.mjs)
- **WHEN** the grant has `workers.check` and a worker of the coordinator delivers a commit, or the coordinator submits one
- **THEN** the hub does for it what `silka verify` does with the tests that the operator listed and whose `needs` are in the commit, a few at a time according to the processors and at most twice without a result, the coordinator reads a delivery that is being checked together with its verdict or with the news that there is none, and without that list only a person starts a check

#### Scenario: Another agent checks a delivery (ensemble-checker.test.mjs)
- **WHEN** the grant names a checker and the coordinator asks it about a finished worker
- **THEN** the hub starts that agent read-only on the delivered commit, without the worker's own claims, and reports its whole answer, with every problem in whatever form it was written, as an opinion that neither passes nor fails the task

#### Scenario: A person looks at an ensemble (ensemble-map.test.mjs)
- **WHEN** the operator runs `silka ensembles`, with `serve` for the live page
- **THEN** it shows the coordinator, every worker, each part with its attempts, the messages and the notes from the journal, marks a delivery as passed only after a verdict, and changes nothing; the page is the same files for every ensemble, gets only data, puts in what others wrote as text, and gives code only of commits that the ensemble delivered

#### Scenario: A person looks at an ensemble inside the interface (tui-ensembles.test.mjs, ensemble-map.test.mjs)
- **WHEN** the operator presses `ctrl+e` in `silka ui`, moves between the ensembles, the workers and the boards, and opens a worker
- **THEN** it shows who waits for whom and who checks whom, the boards with the newest first, and the last delivery and verdict of that worker apart from its own words, within the width of the terminal, without control characters, and no key changes anything

#### Scenario: The coordinator is another agent (ensemble-workers.test.mjs)
- **WHEN** the grant names an agent for the coordinator
- **THEN** its turns run with that agent, read-only, and the workers run with the agent of the grant, which may start while the account of the coordinator is out of usage

#### Scenario: A Codex worker commits (codex-commits.test.mjs, scripts/e2e-ensemble-night.mjs --agent codex)
- **WHEN** the grant sets `allowCodexCommits`
- **THEN** each writing turn of its workers may write only its own worktree entry, the objects and the `silka/` branches of the repository, and the hub refuses to start where a worker could make its Git run a program

#### Scenario: A Codex worker finds what its sandbox takes away (worker-environment.test.mjs)
- **WHEN** the grant sets `allowCodexCommits`, and a worker posts, reads its inbox or starts the browser that `CHROME_PATH` names
- **THEN** the hub takes each message once from a folder that only that worker can write, under its own name and with the same limits, and on Windows the browser answers inside the sandbox of Codex and ends with the program that started it, and Codex does not check the programs of its desktop app before each command

#### Scenario: A Codex turn may not leave its sandbox (shim.test.mjs, worker-environment.test.mjs)
- **WHEN** a Codex turn is read-only, or it writes and the `env` of its agent sets `SILKA_CODEX_ESCALATION=0`, which the hub does for a grant with `allowCodexCommits` unless the operator set another value
- **THEN** it starts, and continues, with `approval_policy="never"`, whatever the Codex configuration of the user approves

#### Scenario: An answer leaves nobody working (ensemble-workers.test.mjs)
- **WHEN** no worker is open and no alarm is set, and the decision has no worker request, submission, note or alarm
- **THEN** it is rejected with the reason, and the same messages are delivered again

#### Scenario: Workers write to each other (ensemble-messages.test.mjs)
- **WHEN** workers post notes, decisions and questions from their worktrees, the coordinator returns `decide`, and the hub restarts or repeats a launch
- **THEN** the author comes from the worktree and the ledger, only a question wakes the coordinator, each post reaches it once, a worker can wait for what others write after a given event, and the next prompt of a worker has the decisions and the posts for its task that it was not given, within a bound, and the same text on a retry

#### Scenario: Workers know who is beside them (ensemble-messages.test.mjs)
- **WHEN** a worker starts or continues while other tasks are at work or about to start
- **THEN** its prompt names them with the first words of each task, and leaves out those that wait for others or have ended

#### Scenario: What the operator tells the coordinator stays there (ensemble-messages.test.mjs)
- **WHEN** the operator posts a note or a question, and a worker starts, reads its inbox, searches or opens that event by its id
- **THEN** the coordinator receives it, no worker does, and a decision or a rule of the operator still reaches the workers

### Requirement: FR-PR-22 Deliveries and verdicts wake the coordinator
The hub SHALL journal each finished worker turn once, with the commit and files it observed and the claims of the worker apart, and each finished operator check of that delivery once. A failed check SHALL name the first tests that failed and what they printed, short, redacted and as data. Both SHALL wake the coordinator. A request for a check SHALL NOT count as one. The last budget turn SHALL wait until every open worker has ended.

#### Scenario: Submit what nobody delivered (ensemble-deliveries.test.mjs)
- **WHEN** the coordinator submits a commit that no worker delivered
- **THEN** the answer is rejected with the reason and the same messages come again, and no verification is requested

#### Scenario: Deliver, submit and verify (ensemble-workers.test.mjs, scripts/e2e-workers.mjs)
- **WHEN** two workers deliver commits, the coordinator submits them and the operator verifies both, one with a wrong result
- **THEN** the coordinator receives one report per worker and one verdict per check, and knows which commit passed

#### Scenario: A check runs out of time (ensemble-deliveries.test.mjs, node-check-runner.test.mjs)
- **WHEN** the check of the operator ends at its limit because one test does not end
- **THEN** the coordinator is woken by a verdict `not_run` with the reason `timeout` and the name of that test, and a later check of the same delivery replaces it

#### Scenario: One verdict comes before another (ensemble-deliveries.test.mjs)
- **WHEN** the coordinator submitted two commits, only one has a verdict, and its answer asks for nothing
- **THEN** the prompt lists the commit that waits, the answer is accepted, and after the last verdict an answer that asks for nothing is discarded again

#### Scenario: A late or changed check (ensemble-deliveries.test.mjs)
- **WHEN** the operator checks a delivery whose session the hub forgot, repeats a check, or the delivery changed its own test
- **THEN** the recorded turn is accepted only for its recorded commit, a removed pass is reported as withdrawn, and the coordinator learns that the check could not run

### Requirement: FR-PR-23 A conversation outlives its hub
The hub SHALL keep what resumes a conversation on disk, without prompts, answers or environment, and SHALL continue a forgotten session in the same workspace under the current configuration. It SHALL NOT continue a cancelled or deleted session, a review, or a turn whose process still runs. A status SHALL NOT present the answer of an earlier turn as the current one.

#### Scenario: Continue after a restart (rack-conversations.test.mjs, scripts/e2e-workers.mjs)
- **WHEN** the hub restarts after a finished turn, or dies during one after the agent said its id, and a follow-up arrives
- **THEN** the agent resumes the same conversation with the same workspace, mode, model and time limit, and the turn number goes on

#### Scenario: Something forbids it (rack-conversations.test.mjs)
- **WHEN** the session was cancelled or deleted, its process is alive, its agent is gone or the policy became stricter
- **THEN** nothing starts and the session stays forgotten

#### Scenario: The agent says its id only at the end (rack-conversations.test.mjs)
- **WHEN** the hub dies during the first turn of Claude Code
- **THEN** the conversation goes on with the id that the hub gave it, and one that ended without opening it cannot be continued

### Requirement: FR-PR-24 A coordinator continues its workers
A coordinator decision MAY name one of the idle workers the prompt offered instead of asking for a new one. The hub SHALL send that follow-up once under one operation, one charge and one receipt, within the same limits as a new worker, and SHALL report the turn as the answer to that request.

#### Scenario: Correct a rejected delivery (ensemble-followups.test.mjs, scripts/e2e-workers.mjs)
- **WHEN** the check of a delivery fails and the coordinator continues that worker
- **THEN** the worker corrects its own copy in a second turn, and its new commit gets its own report and verdict

#### Scenario: The hub dies during a follow-up (ensemble-followups.test.mjs)
- **WHEN** the hub stops before the send, after its receipt, after the launch or before the report
- **THEN** one process ran at most, one turn is charged and the turn is reported once

#### Scenario: The worker cannot take it (ensemble-followups.test.mjs)
- **WHEN** the hub is full, or somebody else is using the worker
- **THEN** the request waits under its reservation, or is reported as not started

### Requirement: FR-PR-25 An ensemble asks for another one
Only for a grant with `coordinator.children`, a coordinator decision MAY request child ensembles. The hub SHALL give each one the whole original request and a part of the turns and agents of its parent, never more access, time or checks than the parent has, and SHALL charge each turn to all its ancestors. It SHALL start each child once, report its end to the parent once, and pass on a commit only after a verdict. A pause of the operator SHALL reach every descendant.

#### Scenario: A checked part comes back (ensemble-children.test.mjs)
- **WHEN** one commit of a child passes every check that its parent gave it
- **THEN** the child ends, what it did not spend returns to its parent, the parent receives the commit with its verdict, and a task that waited for that name starts

#### Scenario: The hub dies at any step (ensemble-children.test.mjs)
- **WHEN** the hub stops before the child is written, after it, while it launches or before its end is reported
- **THEN** there is one child, one project and one report, and every turn is charged once

#### Scenario: A child asks for too much (ensemble-children.test.mjs)
- **WHEN** the children of an answer need more turns or agents than their parent has left, or the depth of the grant is used up
- **THEN** the answer is rejected with the reason, and the tree never spends more than the grant of its root

#### Scenario: Pause, resume and close (ensemble-children.test.mjs)
- **WHEN** a parent pauses a child and the operator stops and resumes the whole tree
- **THEN** no session of the tree runs while stopped, the child stays paused until its parent resumes it, and a closed child reports what it left

### Requirement: FR-PR-26 The hub keeps its pace with many agents
The number of agents SHALL be limited by the grant, the free memory and the processors, not by the code. Each ensemble SHALL advance without waiting for the others, and no program SHALL block the hub while it looks at a delivery.

#### Scenario: Three hundred agents (scripts/e2e-scale.mjs)
- **WHEN** 20 ensembles of 15 simulated agents work in one hub, and in another run that hub is replaced halfway
- **THEN** every part is delivered, no request is launched twice and no commit is missing from its report

#### Scenario: The journal has two formats (run-snapshots.test.mjs, run-draft.test.mjs)
- **WHEN** a directory has only `runs.json`
- **THEN** it stays in that format, a new directory uses the log, and `SILKA_RUN_STORE` decides otherwise

### Requirement: FR-PR-27 A person hears what an ensemble needs and can answer it
The hub SHALL give each needs-human record to the command that the operator set, without a shell, until it succeeds. The approval of a person SHALL name one exact commit, SHALL NOT claim that a test ran and SHALL NOT count as the goal of an ensemble. What an agent writes on the board SHALL be shown as unchecked.

#### Scenario: The command fails or the hub restarts (ensemble-notify.test.mjs)
- **WHEN** the command ends with an error, does not exist, or the hub dies before it ends
- **THEN** the notice stays pending and is sent again later with the same id, and one that arrived is not repeated

#### Scenario: A person approves a commit (verifier-record.test.mjs)
- **WHEN** the operator approves the commit of a turn that ended, and later its worktree changes
- **THEN** the gate opens with `source: human` and no command, and it closes again after the change

#### Scenario: A mission waits for a person (mission-scheduler.test.mjs, T3b)
- **WHEN** a mission waits for verification and another is ready
- **THEN** its place is free for the other one

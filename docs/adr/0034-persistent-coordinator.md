# ADR-0034: Persistent, receipt-backed coordinator wakes

Status: experimental. Accepted on a two-minute live run with a hub crash
(Claude Code, 2026-12-24). An eight-hour run has not been done.

## Decision

This partially supersedes ADR-0018. Silka now owns a small scheduling loop
inside the authenticated Rack host. Agent Rack still owns model execution.
There is no second agent runtime, conversation database or publication path.

Opt in by adding `"coordinator": {"maxAttempts": 3, "timeoutMs": 900000}`
to an existing ADR-0033 grant on a dedicated hub. The policy, matching
registered ensemble, authenticated transport and durable launcher are
mandatory. An ordinary hub starts no coordinator. The coordinator uses the
grant's agent in read-only mode and the same ancestor turn limits. Every
attempt is a fresh session. Waiting holds no model session. Without `timeoutMs` a turn
has 15 minutes. It used to have five, and real turns took four and a half: the bound is
there for a process that hangs, not to stop one that works.

The hub refuses to start a coordinator whose agent cannot enforce read-only.

The hub watches the persistent run store and polls as a fallback. It freezes
up to twelve external events from the setup journal per wake, fewer when the
JSON-escaped prompt would reach 24,000 characters: some agents receive it as
an argument, and Windows caps a command line near 32,767. The rest wait for
the next wake. One message that is too long on its own, and long charter
fields, are cut in the prompt with a marker, never in the stored record. A
timer can also wake an idle coordinator. A message that arrives first does
not cancel it. The assignment, saved context, range and
epoch are supplied as data. The coordinator returns a JSON object with
epoch and updated context. Optional note, submit and wakeAt fields request
a board note, independent commit verification or an ISO time alarm. The
minimum alarm delay is one minute. The coordinator cannot declare a
verification passed. A submission still needs the operator verifier.
This scope does not authorize autonomous worker or child launches. ADR-0035
adds workers that the hub launches on request, for grants that opt in.

## Failure semantics

The run store persists the range, operation UUID, epoch and attempt before
admission. The authority ledger charges once per operation. The native Rack
launcher persists a session receipt before starting a process. On recovery
an existing receipt is never dispatched again. A lost session can consume
a turn even if the process had not started. The same range is retried with
a fresh operation and epoch. This gives at-most-once dispatch per operation,
with possible re-execution of read-only work after interruption.

Pausing the ensemble or halting its run cancels the session and releases the range without blocking
or using an attempt; a decision that already settled commits after resume.
A wake waits for a free hub session before it reserves, so a busy hub costs
nothing. A launch that leaves no receipt started nothing, so it retries the
same operation with backoff and one charge, and counts as a failed attempt
after ten tries.

An account that ran out of usage says so in one short line and exits like any
other error. That is a wait, not a failed attempt: the same range is tried again
after 5, 10, 20 and 40 minutes and then every hour, and no worker starts in the
meantime. Every try costs one turn, so the turn limit and the expiry still end it.
`silka budget` shows the time of the next try and `silka resume` ends the wait. The
line is recognized by its words. An unknown message still blocks after `maxAttempts`, unless the grant has `persist` (ADR-0035).

Only a zero-exit completed session with a valid current-epoch decision can
settle. The hub saves the decision before applying it. Output events, cursor
and context commit in one locked run-store transaction. A crash after
settlement replays the decision without invoking the model. Coordinator
events do not trigger another wake. The cursor stays put on failure.
One code fence around the whole answer is accepted, prose is not. An answer that
cannot be used is kept, without secrets, and the next attempt receives it with the
reason, to correct it instead of thinking everything again. Its length is never a
reason: context, note and tasks are stored whole. A prompt shows what fits, and a
worker whose task was cut is told the command that prints all of it.
After exhaustion or a policy rejection a needs-human event and blocked
reason remain for operator review. `silka resume` (ADR-0033) retries the same
range with fresh attempts once the cause is fixed. Stale epoch writes are rejected.

One hub per configuration directory runs coordinators. A second one exits
with an error instead of reading the first one's sessions as lost. The lease
does not see a hub that predates it.

## Reproduction

- `node --test test/ensemble-supervisor.test.mjs` checks both store backends,
  fencing, concurrent arrivals, alarm waits and retry exhaustion.
- `node scripts/e2e-coordinator.mjs` kills isolated authenticated Rack hosts
  after preparation, reservation, receipt, dispatch, session binding, actual
  worker start, settlement and commit. The worker is a deterministic CLI.
  The test compares process epochs, receipts, budget charges and journal
  effects. It leaves the user's running hub alone.
- `node scripts/e2e-coordinator-night.mjs --live <new-directory>` explicitly
  authorizes up to five real read-only turns. Three candidate reviews are
  spread over the window, eight hours by default. `--minutes 2` runs the same
  checks in a short window and `--agent claude` uses Claude Code instead of
  Codex. The hub is killed and restarted once before the second review. The
  operator checks every answer against an unchanged Node test on an
  independent checkout of the exact commit, verifies context continuity and
  writes report.json plus TAP files. Only a final passed status counts, for
  the windowMinutes it records: a short run says nothing about hours of
  stability. A missed heartbeat or unsupported verdict fails the gate.

The live test exercises a bounded review task. It provides no evidence for
the separate phase-five child-ensemble experiment.


## Shadow routing before child admission

A coordinator can include an optional routes array in its decision. Each entry
contains a one-based message number in the frozen batch, a boolean request
and a short reason. A true request records child-denied with the shadow reason
and an instruction to continue locally. A false request records kept-local.
An omitted decision is unobserved. Neither choice launches a process or
creates an ensemble. The hub binds each decision to the original journal
event, operation, epoch and session in the cursor transaction. These events
never wake the coordinator.

Run `node scripts/shadow-report.mjs <persistent-runs-directory> <project-uuid>`
to list the decision IDs. An optional final grades file contains a JSON array
of {taskId, decisionId, passed} from an independent operator check. The reporter
rejects duplicate and mismatched grades. Ungraded decisions remain separate
and a missing comparison yields null. The difference is denied pass rate minus
kept-local pass rate. It is descriptive, since routing is self-selected.

For an isolated pilot, `node scripts/e2e-shadow.mjs --live <new-directory>`
uses two real read-only turns. First the coordinator routes twelve prepared
briefs. Only after those decisions commit does it see numeric inputs. Local
reference calculations grade every answer. The resulting report.json is
accepted by the reporter. A pilot cannot establish demand on production
tasks or prove that child ensembles would improve outcomes.

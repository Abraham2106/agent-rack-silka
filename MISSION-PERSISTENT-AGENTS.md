# Finish the persistent-agents runtime ("Agent Rack"), then make it the best tool in its category

> **Status:** autonomous execution brief. Written 2026-12-10.
> **Base:** Silka `main` @ `8ce52a4` (`chore: archive historical corpus and renumber ADRs`),
> on top of Agent Rack `0.12.1`, MCP SDK `1.32.2`, Node ≥ 20.
> **How to execute this document:** work the stages in order. Every stage ends at a
> **gate**: spec + implementation + tests (incl. property tests) + eval + telemetry +
> benchmark-vs-baseline, all green in CI. A stage that misses its gate does not advance;
> its real numbers and blocker are recorded in §10 instead of being papered over.
> No human supervision is assumed. Where a decision is genuinely ambiguous, the executor
> picks the option that preserves existing contracts (stored values, public commands,
> serialized keys) and records the assumption inline (§11). Push/merge policy stays with
> the repo owner unless a stage explicitly says otherwise.

---

## 0. Mission

Ship a persistent, multi-agent runtime where long-lived agents run continuously, can be
spawned and multiplied on demand, and are orchestrated from a rack (a registry and
scheduler of agents). Dot listens at all times to Silkas and any other peer, so people
and agents can talk to it and it keeps working between conversations.

**Definition of the runtime in one sentence:** a *mission* is the durable object;
*workers* are ephemeral; the *rack* (Silka + Agent Rack hub) is the only thing that
must survive — everything else can die and be replaced without losing the mission.

## 1. Finish the core

- **Persistent agent runs.** Survive crashes and restarts, resume from durable
  state, and are idempotent. Concretely on today's Silka base: runs already persist
  (`persistent-runs`), launch receipts are written before dispatch, delegation is
  idempotent by key, and the publisher claim is shared per destination+signal.
  What remains to finish the core is listed as gaps in §9 (mission supervisor,
  one-time decision gate, send-turn reservation, hub-revision observability).
- **Agent rack.** Spawn, clone, multiply, pause, resume, kill, and inspect agents
  from one control plane. Today: `delegate`/`send`/`status`, session-capacity
  policy, worktree-per-task isolation, and the TUI exist. Clone/multiply/pause as
  first-class rack operations do not — they land in §7.6/§7.1.
- **Always-on listening.** Dot receives and answers messages from Silkas (and other
  clients) at any time, without polling waste. Today: opaque markers wake Dot, and
  `watch-runs` polls the follow-up list every 1.5 s. Stage 1 replaces the poll with
  an event-driven wake (§7.8 scheduler) and measures the waste before/after.
- **Done means a demo that runs end to end, plus tests that prove it.** The demo is
  the Stage-0 scripted mission (§8): goal → delegate → worker → receipt → wake →
  coordinator decision → next worker → verified artifact, with kill/restart injected
  mid-flight and still exactly one effect per checkpoint.

## 2. Performance goals (measure first, then optimize)

### 2.1 Baseline before touching anything (Stage 0, blocking)

Record, on a clean checkout of the base SHA, with scripts committed under
`evals/perf/` (so anyone can reproduce):

| Metric | How to measure | Current known anchor (re-measure, don't trust) |
|---|---|---|
| Tick latency (supervisor idle/busy) | ADR-20 paired blocks | idle p50 227→41.9 ms and busy 431.5→80.3 ms after stable-tick change |
| Observation latency (status poll) | ADR-17 paired protocol | p50 477→2.8 ms runtime-only path (simulated Rack) |
| Replay latency (confirmed delivery) | ADR-21 paired blocks | Linux 153→39 ms; Windows 311→35 ms, lock creations 1400→0 |
| Startup time (hub ready / bridge ready) | `e2e-delegation.mjs` baseline line prints both | one recent run: hubReadyMs 14374 under load; typical ~2 s idle |
| Throughput (delegations/min, events/s) | synthetic load harness (Stage 2) | not yet measured |
| RAM / CPU (hub idle, per worker, per tick) | OS counters sampled over 60 s idle + loaded | not yet measured |
| Binary / install size | `npm ci` tree size + repo size | not yet measured on this base |
| Tokens per task | existing evals/token accounting (`metrics/fields.mjs`, `sin dato` honesty) | measured per eval case; aggregate baseline missing |

Baseline output is a committed file (`evals/perf/baseline-<sha>.md`) plus the raw
numbers. **No optimization claim is valid without a paired before/after run**
(alternating order, warm-up discarded, median + p95), following the ADR-17/20/21
protocol already in this repo.

### 2.2 Targets (~100× where the math allows it, honest numbers where it doesn't)

- **100× faster hot paths** that are pure local work: observation, replay,
  bookkeeping. Precedent in-repo: ADR-17 (477→2.8 ms p50 ≈ 170×) and ADR-21
  Windows replay (≈9×) prove the class is reachable; the remaining hot paths are
  tick scheduling (§7.8) and status fan-out (§7.2 traces).
- **100× lighter control plane:** lazy-load everything optional (precedent:
  rack-boundary probe counts module loads; keep hub lane free of TUI/Runs imports),
  pool reusable clients/connections, batch durable writes (one writer per store,
  atomic rename — already the pattern), zero-copy where it is free (no string
  rebuilding in hot loops; measure first).
- **RAM/CPU:** idle must trend to near-zero: event-driven wake instead of polling,
  backpressure instead of busy loops, dead-code removal enforced by the
  rack-boundary test.
- **Token efficiency:** minimum tokens for the best result — prompt caching where
  the provider supports it, compact context (the <1 KB handoff pattern already
  demonstrated), structured outputs only, routing small tasks to cheaper
  models/paths (§7.11). Token savings are only claimed against eval-measured
  usage with a declared source; `sin dato` stays `sin dato`.

### 2.3 Legitimate tricks, in order of preference

Profile first (`--cpu-prof`, paired microbenchmarks in `evals/perf/`), then:
algorithmic fixes (avoid re-scans, count once per schedule — ADR-20 pattern),
caching with explicit invalidation, batching durable writes, pooling, lazy
loading, backpressure, event-driven I/O replacing poll loops. Dead-code removal is
a performance feature: every removed barrel/module is load time and RAM returned.

If a 100× target is missed, the stage report publishes the real number, the
remaining bottleneck, and what would be needed — never a rounded-up claim.

## 3. Rigor

- **Empirical or it didn't happen.** Every claim ships with a measurement or a test.
- **Every bug becomes a property test plus a regression test.** The two seed bugs
  already in the repo (nonzero-exit receipted as `completed`; concurrent publishers
  losing confirmation) are the template: property first, fix second.
- **Implicit invariants — make them explicit, then prove or refute.** Minimum set
  for this runtime (each gets a spec section in `openspec/specs/`, a property test,
  and either a proof sketch or a documented counterexample):

  1. **At-most-one effect per checkpoint:** one accepted decision, one publish,
     one worker launch per (run, event, turn) — under duplicates, restarts, and
     concurrent consumers.
  2. **At-least-one durable record:** every terminal worker turn ends with exactly
     one receipt bound to (project, run, session, turn); replay returns the same id.
  3. **No lost messages:** a message accepted by `send` is readable from the run
     inbox after any single-process restart.
  4. **No false completion:** `completed` is never receipted from a nonzero exit;
     unknown exit stays `terminal_unknown`, never upgraded.
  5. **Delivery ≠ receipt ≠ verification:** three separate states, never conflated;
     a wake proves nothing about execution, and execution proves nothing about
     correctness.
  6. **Idempotent retry:** retrying with the same key+payload returns the same
     session/receipt; same key with different payload conflicts; ambiguous launch
     is reconciled, never blindly re-sent.
  7. **Authorization by binding, not by text:** access follows (project, session,
     run) bindings; comment/message text never grants permission.
  8. **Isolation:** a worker's writes stay in its worktree; lost/moved/mismatched
     worktrees fail closed instead of falling back to the main checkout.

  Proof method per invariant: property-based tests over the state stores
  (`fast-check`-style generators — hand-rolled if no dependency is acceptable),
  plus a written model in the spec. Where a full formal proof (TLA+/Alloy/Lean)
  is proportionate — the publisher claim and the decision gate are the candidates —
  produce the model and check it; otherwise the property suite plus fault
  injection is the proof obligation, and the gap is recorded in §10.
- **Fuzzing and fault injection are part of Done:** kill -9 the hub/observer
  mid-flight, duplicate and reorder deliveries, slow I/O (injected delays),
  partition the publisher from GitHub (fake), corrupt a state file (must fail
  closed with `E_STATE`, never silently reset). Each fault gets a named test.

## 4. Principles to follow

- **SDLC with CI gates.** Spec → design (ADR for anything structural) → implement →
  test → review → release → maintain. CI (`.github/workflows/`) must run:
  `npm ci`, `npm run spec:validate`, `npm test`, synthetic e2e, `evals:smoke`, and
  the perf sanity subset. A red gate blocks the stage, not the conversation.
- **Brooks — The Mythical Man-Month.** Adding agents does not add speed linearly.
  Keep interfaces between agents small, communication costs low, design conceptually
  unified. **Surgical-team pattern:** one owner of the design (the mission
  supervisor/Dot role), specialists (workers) around it. Nobody else rewrites the
  coordinator mid-mission.
- **The Bitter Lesson.** Prefer general methods that scale with compute and search
  over hand-coded cleverness. Give agents a *free-hands* harness: do not cap them
  with rigid scripts or over-constrained workflows. Constrain **outcomes** (tests,
  evals, invariants), not paths.
- **One authority per state.** Mission state has exactly one writer path (the durable
  store + locks already in `lock.mjs`); observers may read, only the supervisor
  advances. Two invisible owners of the same operation is a bug by definition.
- **Compatibility:** Agent Rack without Persistent Runs keeps working exactly as
  today. Every new layer is opt-in via connector profile and removable.

## 5. Skills

- The **Poteto skill pack** (`poteto-mode`, installed locally) may be read and used
  whenever judged useful, on demand — its playbooks (autonomous-run, hillclimb,
  investigation, shipping) are reference material, not mandatory ceremony.
- Keep only skills that can be invoked **implicitly** (model-invoked from a clear
  trigger). Skills that need explicit human invocation stay available but never
  load by default. This repo's own loaded-by-default text was already pruned to the
  minimum that automated checks cannot catch (see `CLAUDE.md`); new prose must
  justify itself against the same bar: *if a test, type, schema, or doctor check
  can say it, the prose goes.*

## 6. Core completion (do this before new features)

In order — each with its regression/property tests:

1. **Mission supervisor** (`silka` + rack): one loop per run that reads
   inbox/receipts and advances the mission: delegate → observe → publish →
   await decision → validate once → delegate next → verify artifact → close or
   correct. Survives its own restart from the journal alone. *(Closes the gap
   demonstrated in arms B/B′/C: today the loop is orchestrated by hand.)*
2. **One-time decision gate:** validate (runId, eventId, commentId, draft hash),
   accept exactly once under withFileLock, expose `stored` vs `queued` distinctly,
   fail closed on ambiguity with zero writes.
3. **Send-turn reservation:** every follow-up turn (`silka_delegation_send`) gets
   the same reserve→receipt→publish path as first delegations, bound to the exact
   turn. *(This is the PR already scoped after B′; it is a core fix, not a
   feature.)*
4. **Hub-revision observability:** persist serving hub identity/revision +
   worker mapping on receipts so any run can be diagnosed post-hoc from state
   alone (no transcripts, no secrets).
5. **Event-driven wake:** replace the 1.5 s follow-up poll with push wake where
   the transport allows it; keep poll as measured fallback with its cost printed.

Gate for §6: the Stage-0 demo mission (§8) passes with kill/restart injected,
under property tests for invariants 1–4.

## 7. New features (each ships spec + tests + property test + eval + telemetry + benchmark)

Order is dependency order, not enthusiasm order. A feature that cannot meet its
gate ships behind its profile flag and is reported as partial — never silently.

1. **Multiplayer.** Several users/agents share one rack and sessions: presence,
   shared cursors/state, CRDT-based conflict-free sync of the shared mission
   state, roles and permissions, live co-working. Humans can watch, interrupt, or
   take over any agent (takeover = binding transfer recorded in the journal, never
   a silent hijack).
2. **Telemetry and traces.** Low-overhead, OpenTelemetry-compatible structured
   logs/metrics/traces for every agent step, tool call, message, and token spend.
   Any run replayable and explainable. Live trace viewer with flame graphs and
   per-agent cost breakdown (extends the existing TUI; web view reuses the same
   event stream).
3. **Evals.** Reproducible suite scoring task success, latency, cost, tokens,
   robustness. Runs in CI, tracks regressions, gates optimizations. LLM-judge
   backed by deterministic checks (judge verdicts never override a failing
   deterministic probe). Public leaderboard of rack configurations (model ×
   harness × budgets) generated from CI artifacts.
4. **Time-travel debugging.** Snapshot every agent step (inputs, tool calls,
   outputs, state hash). Rewind, fork from any point, edit state/prompt, re-run.
   Deterministic replay from recorded traces (fake-provider mode), with diffing
   between two runs in the trace viewer.
5. **Self-improving agents.** Agents propose patches to their own prompts, tools,
   and harness; candidates are tested against the eval suite (paired, seeded);
   only winners are kept. Every self-edit is versioned and reversible, with
   automatic rollback when evals drop. A self-edit that touches evals, gates, or
   its own promotion rule is out of bounds by construction.
6. **Agent spawning and swarms.** An agent can spawn sub-agents, clone itself,
   and run N variants in parallel (best-of-N with deterministic selection,
   debate, tournament). Budgets (tokens, CPU, RAM, time) are inherited from the
   parent and enforced by the rack, so multiplication never runs away.
   (`SILKA_MAX_DEPTH` lineage rules remain the hard ceiling.)
7. **Shared memory layer.** Persistent short-term (run), long-term (project),
   and shared (multi-agent) memory. Semantic search over the local store,
   automatic summarization into the <1 KB handoff shape, forgetting by decay/
   supersession (never silent deletion of evidence), provenance on every fact
   (source run/event/hash), per-agent and per-user scopes enforced by bindings.
8. **Scheduler and triggers.** Agents wake on cron, webhooks, file changes,
   messages, or other agents' events. Priorities, fair scheduling, queues with
   backpressure. Idle cost ≈ 0: no poll loops without a measured reason. (This
   is where the §6.5 poll replacement lands permanently.)
9. **Universal connectors.** MCP-native tools plus plugins for chat apps
   (Slack, Discord, Telegram, WhatsApp), email, calendar, git, browsers, voice.
   Hot-loadable, capability-based permissions, credentials only via the profile's
   env (never stored in run state). GitHub remains the reference connector: opaque
   markers only, never a prompt bus.
10. **Sandboxing and safety.** Every agent runs isolated (microVM, container, or
    WASM where the host supports it; worktree+plan-mode is the current floor and
    is reported as such, not upgraded rhetorically). Least-privilege tool access,
    network allowlists, secrets vaulting (env-only, redacted in all outputs),
    human approval gates for risky actions (merge, publish, spend), full audit
    log. Flag-arrival is never reported as enforcement.
11. **Cost and budget control.** Per-agent/per-user/per-task budgets with live
    spend tracking, automatic model routing (cheap model first, escalate only on
    eval/verification failure), semantic caching for identical sub-tasks,
    alerts and hard stops. Budget exhaustion pauses the mission durably — it
    never kills state.
12. **Live dashboard and CLI.** Real-time rack view (all agents, status, load,
    cost, traces) in web UI and terminal UI (the TUI is the base; web is a thin
    viewer over the same event stream). One command to spawn, inspect, talk to,
    or kill any agent. Voice interface so Dot can be talked to hands-free
    (transcription in, structured intent out; same authorization bindings).
13. **Distributed rack.** Agents across machines: automatic placement, failover,
    state migration, local-first operation that syncs when online. Same rack on
    laptop, server, or edge device. The journal is the replication unit; split-brain
    must fail closed on the mission's single writer.
14. **Agent-to-agent protocol.** Open, minimal, versioned protocol for agents to
    discover each other, delegate tasks, negotiate, and share results. Typed
    messages, at-least-once delivery plus idempotency (the invariants in §3 are
    the contract). Silka's run protocol v2 is the seed; the spec, not the code,
    is the deliverable.
15. **Packaging and ecosystem.** Shareable agent templates and recipes, a registry
    to publish and install them (by hash, verified), one-line install,
    reproducible builds with signed releases. Recipes stay declarative
    (`silka.json` shape) and capability-scoped.

## 8. The demo (Stage 0 script, also the standing acceptance test)

One command runs the whole story end to end on a disposable repo with fakes where
fakes are honest (provider, GitHub) and real everywhere else:

1. User states one goal. Dot turns it into a first delegation (criterion included).
2. A worker executes in its worktree and returns an artifact + structured result.
3. Silka records the receipt (bound to run/session/turn, exit code honest).
4. Publisher sends exactly one opaque marker; Dot wakes, reads evidence via
   Silka, and replies with one decision (criterion or correction).
5. Gate accepts the decision exactly once; next worker starts from it.
6. **Fault injection:** kill the observer mid-flight and restart it; replay the
   same marker twice; deliver two coordinator messages concurrently.
7. Final artifact is verified by deterministic checks (not by the worker's claim);
   the run closes with a <1 KB handoff a fresh coordinator could resume from.

Pass criteria: one POST per checkpoint, one accepted decision, one worker launch
per stage, zero CP1 relaunches, hashes match, all receipts present after restart.

## 9. Known gaps on the current base (from measured trials, not speculation)

| Gap | Evidence | Closed by |
|---|---|---|
| No mission supervisor; loop orchestrated by hand | Arms A/B/B′/C run by external harnesses | §6.1 |
| Decision consumption not gated/idempotent in the path | C2b decision recorded, consumption still manual | §6.2 |
| Send-turns (CP2/CP3 in one session) have no publish reservation | Arm B: turns 2–3 published 0 | §6.3 |
| No hub/revision persisted on receipts | C observability audit | §6.4 |
| Wake relies on 1.5 s polling loop | `run-followup.mjs` watch loop | §6.5 → §7.8 |
| Exit code often `null` upstream (agent-rack `getInfo`) | Arms A/B: honest `terminal_unknown` | upstream fix or §3 invariant 4 monitoring |
| Ablations at ceiling (10/10 all arms) | Agent-text ablation, 9/9 valid | §11 assumption A2 (second-task replication) |

## 10. Report format (per stage, no exceptions)

Each stage closes with a short report committed under `docs/reports/`:

- **Achieved:** what demonstrably works, with links (PR, run, artifact hashes).
- **Numbers:** before/after table from the paired benchmarks; target vs actual.
- **Invariants:** proven (test/model), refuted-and-fixed (counterexample), or open.
- **Left:** exact next blocker and the smallest next step.
- **Assumptions exercised:** which §11 assumptions the stage relied on and whether
  they held.

## 11. Assumptions the executor may make (record which ones each stage uses)

- **A1 — Fakes are honest boundaries.** Provider/GitHub/Dot may be faked in tests
  provided the fake sits at the same interface the real component uses, and every
  report labels fake vs real. A fake never upgrades a claim.
- **A2 — Ceiling results are weak evidence.** A saturated rubric (all arms 10/10)
  licenses pruning only with a second-task replication before it becomes standing
  policy. Until then, prunes are documented as reversible.
- **A3 — One writer per mission.** If two components both advance the same run,
  that is a defect to remove, not a feature to coordinate.
- **A4 — Stored values are contracts.** Persisted states, serialized keys, public
  flags, and marker formats do not change shape silently; migrations are explicit
  and tested both directions.
- **A5 — No silent model/worker substitution.** If the pinned model or launcher is
  unavailable, the stage stops and reports; it never upgrades itself to a
  different model and calls it the same arm.
- **A6 — Human gates are real.** Merge, publish-to-main, spend, and takeover are
  human-authorized unless the user says otherwise in the task. Autonomous means
  *unsupervised execution of the agreed plan*, not unsupervised authority.

## 12. Definition of done

- [ ] All §6 core items implemented, with the §8 demo passing under fault injection.
- [ ] §2 baseline published and every optimization claim paired before/after.
- [ ] §3 invariants each have a property test; publisher-claim and decision-gate
      invariants additionally have a checked model or a documented counterexample.
- [ ] Fuzz/fault-injection suite green in CI (kills, duplicates, reordering, slow I/O).
- [ ] §7 features shipped in dependency order, each behind its gate; anything
      partial is labelled partial with its blocker (§10), never implied done.
- [ ] Eval suite green in CI and gating optimizations; leaderboard generated from
      CI artifacts.
- [ ] Final report (§10 format): achieved, real numbers, invariants status, and
      what is left — including every target that was missed and why.

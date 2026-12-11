# Mission persistent agents — closing stage report

- Work package: FINAL-DEMO-REPORT, originally written at `03022b1`; this update verified at
  `feat/run-sync-autosync-net` @ `ab9b7f0` (full `ab9b7f06b88a4a551a3a8a7f96888443e739fc29`), base baseline `8ce52a4`.
- Date: 2026-12-10. Machine: win32, AMD Ryzen 5 7535HS (12 logical), Node v24.22.3 (`evals/perf/baseline-8ce52a4.md`, `node --version`).
- Governing brief: `MISSION-PERSISTENT-AGENTS.md` (§1, §6–§11). §8 demo harness (outside repo, per brief):
  `%TEMP%\opencode\mission-demo\demo.mjs`; raw evidence `%TEMP%\opencode\mission-demo\results.json`
  (plus `artifacts/draft.md`, `artifacts/guide.md`); fake-mode smoke evidence `results-fake-smoke.json`.
- Verification at `ab9b7f0` (fresh run for this update): `npm test` — 744 tests, 743 pass, 1 skipped, 0 fail,
  179422 ms. (At the original `03022b1` stage: 668 tests, 667 pass, 1 skipped; `evals:smoke` exact 6/6,
  rubric 2/2; `spec:validate` 19/19; `pack:check` OK — not re-run in this update.) No commits/pushes by this stage.

## 0. Beta scope (2026-12-10 update)

Postponed items are now tracked in `FUTURE.md` and no longer count against the beta. Rows below whose only
gap is postponed work read `FULL (beta) · FUTURE` with the postponed part named. Completion over the beta
scope (5 core §6 rows + 15 §7 rows = 20):

- Implemented with tests: 20/20 (100%). §6.4 moved PARTIAL → FULL (`test/receipt-hub-identity.test.mjs`).
- Of those, the five §7 rows marked FULL without measured value (7.5, 7.6, 7.7, 7.11, 7.14) are under P2
  review; their verdicts (KEEP / FLAG-OFF experimental) are recorded in §7 of this report when taken.
- Implementation status is not evidence of value: the per-feature evidence table in
  `docs/reports/triage-branch-a.md` (rule: no number and no test ⇒ UNPROVEN) still governs what the README promises.

## 1. Achieved

Core (§1/§6): persistent runs with launch receipts, idempotent delegation and shared publisher claim were
already on the base and are retained. Added and shipped:

| Item | Status | Evidence (pointer) |
|---|---|---|
| §6.1 mission supervisor (stateless, journal-derived) | FULL | `src/silka/mission-supervisor.mjs`, `test/mission-supervisor.test.mjs`, live demo §4 |
| §6.2 one-time decision gate | FULL | `persistent-runs.mjs acceptDecision`, `test/decision-gate.test.mjs` |
| §6.3 send-turn reservation | FULL | `test/send-reservation.test.mjs`, `run-connector.mjs reserveSendTurn` |
| §6.4 hub-revision on receipts | FULL | 2026-12-10: every newly minted receipt carries `hub: { version, revision, nodeId? }` (`src/silka/silka-build.mjs`, `persistent-runs.mjs` minting, `runs/sync-validation.mjs`), `test/receipt-hub-identity.test.mjs` (3). Earlier state: No `hubRevision`/`silkaSha` field on receipts (grep `src/`: 0 hits). Receipt shape (`persistent-runs.mjs` minting + closed-key binding) binds project/run/session/turn/messageId, status/execution/exitCode, `observedAt` — no serving-hub identity/revision. Writer identity IS persisted on the run record (`writerNodeId`/`writeEpoch`) and in packet `sync.writerNodeId/writeEpoch` (`run-sync.mjs`), but not copied onto receipts; post-hoc diagnosis from a receipt alone is incomplete. `silka doctor` reports live hub health. |
| §6.5 event-driven wake | FULL | `src/silka/watch-wake.mjs` (fs.watch on runs store, labeled 30 s safety-net fallback), `test/event-driven-wake.test.mjs` |

Features (§7, dependency order):

| § | Status | Shipped piece / gap |
|---|---|---|
| 7.1 multiplayer | FULL (beta) · FUTURE: CRDT (see FUTURE.md §1) | Presence, roles/grants, holder claim + takeover (`persistent-runs.mjs`, `test/multiplayer.test.mjs`). CRDT sync NOT-DONE: single-writer claims, no conflict-free merge. |
| 7.2 telemetry/traces | FULL (beta) · FUTURE: live viewer (see FUTURE.md §3) | Shipped scope FULL: structured telemetry per run step (`telemetry.mjs`, `test/telemetry.test.mjs`) + static self-contained HTML trace viewer (`trace.mjs`, `evals/perf/trace-view.mjs`, `test/trace-view.test.mjs`). Gap: not a live-streaming viewer (NOT-DONE). |
| 7.3 evals | FULL (beta) · FUTURE: exercised real judge (see FUTURE.md §10) | Eval gate vs baseline + committed leaderboard (`evals/perf/compare.mjs`, `88dc476`). Real judge wired (`evals/lib/judge-real.mjs`, deterministic-first composition in `test/evals-judge.test.mjs`, fake exec only): real judge wired, manual/credentialed runs only; CI smoke stays simulated; unexercised with real credentials by design. Tokens stay N/D with the fake model. |
| 7.4 time-travel | FULL (beta) · FUTURE: in-place edit (see FUTURE.md §4) | Snapshot/fork/replay/diff over the journal (`run-snapshots.mjs`). No in-place edit of state/prompt before re-run. |
| 7.5 self-improving | FULL | Propose → eval-gated apply → rollback; edits touching evals/gates/promotion refused (`self-edit.mjs`; evaluate runner is injected library-side, bridge exposes propose/apply/rollback). |
| 7.6 spawning/swarms | FULL | Budgeted best-of-N variants with deterministic first-passing selection (`mission-supervisor.mjs` variantPass, `test/swarm-variants.test.mjs`); `SILKA_MAX_DEPTH` ceiling unchanged. |
| 7.7 shared memory | FULL | Run/project/shared facts with provenance (source run/event/hash), supersession, <1 KB run summary handoff (`memory.mjs`, `test/run-memory.test.mjs`). |
| 7.8 scheduler/triggers | FULL (beta) · FUTURE: webhook listener (see FUTURE.md §5) | Fair multi-mission scheduler with cron/file-change/message triggers and backpressure (`mission-scheduler.mjs`, `test/mission-scheduler.test.mjs`). Inbound webhook HTTP listener NOT-DONE: `run-sync-server.mjs` routes are sync-only (`/runs/:id/packet`, `/runs/import`, `/runs/:id/failover`, `/healthz`) — no generic webhook route. |
| 7.9 connectors | FULL (beta) · FUTURE: email/calendar, real chat/voice clients (see FUTURE.md §6–§7) | Registry with capability gates; built-ins are `github`, `webhook`, `chat`, `voice` (`connectors.mjs` `BUILTIN_CONNECTOR_IDS`). Chat+voice shipped behind injected `send`/`transcribe` interfaces (chat token from env `SILKA_CHAT_TOKEN`); real provider HTTP clients/speech engines remain operator-injected NOT-DONE. Email/calendar NOT-DONE. |
| 7.10 safety | FULL (beta) · FUTURE: microVM/container/WASM sandbox (see FUTURE.md §9) | Policy gate + one-time approvals + audit telemetry (`safety-policy.mjs`). Isolation floor remains worktree + verified plan launcher; no microVM/container/WASM sandbox is claimed. |
| 7.11 budgets/routing/cache | FULL | Per-run budgets with durable pause, cheap-first routing escalation on verify failure, exact-hash semantic cache (`budget.mjs`, `routing.mjs`). |
| 7.12 dashboard/CLI | FULL (beta) · FUTURE: hands-free voice UI (see FUTURE.md §7) | CLI rack snapshot/halt/resume/talk (`rack-view.mjs`, `silka rack …`) + static read-only web dashboard with loopback-only `silka rack serve` regenerating per request (`rack-dashboard.mjs`, `test/rack-dashboard.test.mjs`) — read-only dashboard scope FULL. Hands-free voice UI NOT-DONE (voice connector is transport plumbing only, §7.9). |
| 7.13 distributed rack | FULL (beta) · FUTURE: CRDT, placement, remote wake (see FUTURE.md §1–§2) | Packet sync export/import/failover, single-writer epoch CAS (`run-sync.mjs`), over authenticated HTTP: loopback plaintext, non-loopback TLS (`run-sync-server.mjs`, `test/run-sync-network.test.mjs`, `test/run-sync-tls.test.mjs`); continuous autosync loop (`run-sync-loop.mjs`, `test/run-sync-autosync.test.mjs`, `test/run-sync-autosync-net.test.mjs`). Remaining: CRDT/multi-writer merge NOT-DONE, automatic placement NOT-DONE, no remote wake channel — remote-only changes surface at next local wake/fallback tick (`run-sync-loop.mjs` topology note). |
| 7.14 A2A protocol | FULL | Versioned `silka-a2a` v1 envelope over the run journal with at-least-once delivery + idempotency (`a2a-protocol.mjs`); negotiation execution is library-only. |
| 7.15 packaging | FULL (beta) · FUTURE: hosted registry, signed tarballs (see FUTURE.md §8) | Declarative templates + local hash-verified registry publish/install/list with Ed25519 signing (`templates.mjs`, `release-signing.mjs` wired into publish/install/sign, `silka template …`, `test/release-signing.test.mjs`) — local scope FULL. Hosted registry NOT-DONE; signed tarballs NOT-DONE. |

## 2. Numbers vs baseline `8ce52a4`

Source: committed `evals/perf/compare-3dd64b4.md` (baseline `8ce52a4` → current `3dd64b4`, gate PASS 12 /
FAIL 0 / SKIP 1 / REPORT 2; no full compare at `ab9b7f0` in this update, so HEAD-vs-baseline perf deltas
beyond that compare are N/D). Gate threshold: latency fails only on >25% median regression beyond an absolute
floor; RAM/CPU fail on >25% relative (no absolute floor).

| Metric | Baseline 8ce52a4 | Current (3dd64b4 compare) | Verdict |
|---|---|---|---|
| Hub startup to ready | 2424.83 ms | 2326.03 ms (−4.07%) | PASS |
| Bridge startup | 729.87 ms | 707.05 ms (−3.13%) | PASS |
| Supervisor tick idle / busy | 3.77 / 6.29 ms | 3.81 / 6.37 ms (+1.06% / +1.27%) | PASS |
| Terminal observation `observeRuntime` / full status | 2.62 / 421.23 ms | 2.53 / 422.35 ms | PASS |
| Confirmed replay fast / locked | 0.26 / 2.45 ms | 0.27 / 2.59 ms | PASS |
| Hub working set idle / load | 144.24 / 207.33 MiB | 156.12 / 210.67 MiB | PASS |
| Hub CPU load | 62.32% | 66.29% (+6.37%) | PASS |
| Hub CPU idle | 8.80% | 9.54% (+8.41%) | PASS |
| Install size / tracked repo | 98.74 MiB / 3.46 MiB | 98.74 MiB / 5.21 MiB | REPORT (not gated) |
| Tokens per eval smoke case | N/D | N/D | SKIP (fake model reports no usage; never estimated) |

CPU-idle story: `compare-3dd64b4` measured 9.54% idle vs the 8.80% baseline (+8.41%, PASS). Earlier stage
re-runs at `102cf07` measured 6.54% / 7.19% / 8.36% (plus a resources-only 10.28%) against the same baseline,
and the original 13.25% FAIL was not reproduced — idle CPU is noisy across windows. Labeled follow-up
(recommendation, not a measured fact): add an absolute floor for CPU-idle so one noisy window cannot fail
the relative-only gate. No 100× claim is made for hub startup, ticks, or observation (medians within noise
of baseline); idle CPU is not near zero.

Live-demo timings (this stage, `results.json`): preflight direct probe 10190 ms (exit 0, text `ok`);
hub ready 2451 ms (ephemeral port 54354, pid 29384); CP1 worker 20652 ms and CP2 worker 21303 ms
(launcher invocation → result, §4); whole harness 67547 ms including preflight and 53 supervisor passes.

## 3. Invariants status

Property/fault suites: `test/run-invariants.test.mjs` (P1: 200 seeded interleavings; Inv3: 32 seeds;
Inv4: 150 seeds; Inv5: 64 seeds; Inv6/P6: 32 duplicate-call sequences) and
`test/run-fault-injection.test.mjs` (kill/reorder/duplicate/slow/corrupt-state faults), plus
`test/mission-supervisor.test.mjs`. At the original `03022b1` stage: targeted 22/22 pass, full suite 667 pass / 1 skip;
this update re-ran the full suite at `ab9b7f0`: 743 pass / 1 skip (header).

- P1 at-most-one effect per checkpoint — holds (property + fault suites, live demo faults §4).
- P2 at-least-one durable receipt per terminal turn — holds (receipt bound to project/run/session/turn in demo).
- P3 no lost accepted messages across restart — holds (Inv3, 32 seeds).
- P4 no false completion — holds (Inv4 over 150 random (status, exitCode, evidence) triples; live demo receipts exitCode 0).
- P5 delivery ≠ receipt ≠ verification — holds (Inv5, 64 seeds; supervisor `complete` required injected verify, not just publish).
- P6 idempotent retry / conflict on different payload — holds (32 seeds with the real delegation ledger).

Bounded model: publisher claim checked exhaustively to depth 18 — 57 states, no double-post reachable
(commit `308391d`, test `M1` in `run-fault-injection.test.mjs`). Open counterexamples: none found. Known
residuals: the decision-gate invariant has property tests but no checked formal model (only the publisher
claim does); upstream `getInfo` exitCode/token visibility remains unreliable in general (§9 of the brief) —
in this live demo both receipts recorded exitCode 0, and token usage for CP1/CP2 was not captured (N/D).

## 4. Demo evidence (live leg, §8 story)

Mode: **live** (real worker). Harness: `%TEMP%\opencode\mission-demo\demo.mjs` (`--mode auto`);
evidence: `%TEMP%\opencode\mission-demo\results.json`, artifacts `draft.md`/`guide.md` beside it.
Disposable repo: 3 files (`README.md`, `src/tracker.mjs`, `data/items.json`), base commit
`d4642acd6714ce8f655780a69968d66a67e4b6f2`. Isolated hub on ephemeral port 54354 (own pid; config via
`writeEffectiveAgentRackConfig`), delegation-mcp bridge over stdio, runCompletion target
`local/demo` PR 1 with `wakeOnMessages:false`, counting in-process fake publisher (no GitHub, no `gh`).
Workers: real OpenCode via a demo-authored read-only launcher
(sha256 `f2e368137ef63880cdce9b472f856fc3b13652b40e40f2b4c9dbd5691d07579b`) running
`opencode run --agent plan -m opencode/hy4-flash-free` in each pinned worktree; model argument recorded
on every invocation. The launcher is plan-mode enforcement authored for this demo, not an attested sandbox.

- Preflight: `opencode models opencode` lists the pin; direct probe exit 0 in 10190 ms, text `ok`,
  session `ses_d9fd092c1ffe1wJO9lvAhWU1Co`. (First auto attempt fell back to fake because of a harness
  PATH-case bug on Windows — `results-autoattempt1-pathbug.json`; root-caused, fixed, re-run live. No model substitution.)
- Project `c3dae22c-770b-46fb-af0b-0458885a5457`, run `f0b4eeea-8bba-493a-856c-a2c75a26d061`.
- CP1 (fresh session, same run): session `aef2355e-803f-4378-ab3a-10eac881d9ad`, receipt
  `e5687c11-034b-4a90-9e87-247683a8bb96`, fake comment 7001, OpenCode session `ses_d9fd0467effeBnyLbr4oq9Lnoq`,
  exit 0, ~20.7 s. Harness saved summary as `draft.md`, sha256 `8567aeb71fc3a37ab48ff9f56cc8cbfb77568c79c454d6b755787e31250ffb40`.
- CP2 (fresh session, same run): session `5b407ae9-c138-41a6-992a-dbe507a045bf`, receipt
  `54e68746-f1ec-4583-9676-076c61d13d91`, fake comment 7002, OpenCode session `ses_d9fcfed63ffe3QcaWFsLbiOm31`,
  exit 0, ~21.3 s. Harness saved corrected summary as `guide.md`, sha256 `d97bf5fe3f6adf4c1bf021d54b61f112ecf63c3564cb2e934c5ad8aa9f411cb8`.
  Injected supervisor verify (saved-file hash matches + receipt completed) → state `complete` (and again on re-pass).
- Coordinator decision: bound to (run, CP1 receipt, commentId 7001, draft sha256) via `silka_run_accept_decision`;
  first accept event `eba4b4ab-5cf6-4eab-9875-418b464b8dd9`, `alreadyAccepted:false`.
- Fault (a) supervisor kill/recreate between CP1 receipt and CP2 launch: fresh instance, same store →
  `waiting-decision`, CP1 delegate calls stayed 1. Fault (b) decision replay: `alreadyAccepted:true`, same
  decision event id, CP2 delegate calls unchanged (0 before launch). Fault (c) duplicate publish pass
  (fresh supervisor pass + direct `runFollowupPass`): CP1 fake publish calls stayed 1 total.
- Counts: delegate calls CP1 = 1, CP2 = 1; launcher invocations = 2 (one per checkpoint, `modelArg` pinned
  both times); fake publishes = 1 per checkpoint; all worker worktrees and the disposable repo clean (`git status` empty).
- Honest caveat (fixed since the demo): at demo time delegation reported `structured:false`, files/tests `[]`
  for both checkpoints because each worker prefaced its JSON with a prose sentence that `parseResult` did not
  extract (the JSON bodies themselves were accurate; the harness saved the returned text verbatim as the
  artifacts above). Fixed by `4af8dd8`: `parseResult` now scans balanced-brace groups (string-aware, last
  qualifying group) in `delegation.mjs`, with regression tests in `test/delegation.test.mjs`; documented
  residual: a stray unmatched brace in the preamble is discarded. Cleanup: only demo pids killed, port 54354 verified closed,
  runtime token file removed, work dir removed (`workRemoved:true`); both checkouts untouched.

## 5. Left / blockers

- Upstream exitCode/token visibility: agent-rack `getInfo` still often reports `null` exitCode (brief §9);
  this demo's receipts did record exitCode 0, but CP token usage was not captured (N/D, never estimated).
- Structured-result extraction — FIXED after the demo by `4af8dd8` (balanced-brace extraction in
  `delegation.mjs parseResult`, `test/delegation.test.mjs`); residual there: stray unmatched preamble brace discarded.
- Network transport shipped (authenticated loopback HTTP + non-loopback TLS + autosync loop, §7.13), but
  autosync has no remote wake channel. Remaining gaps: CRDT/multi-writer merge beyond single-writer CAS,
  multi-host automatic placement, inbound webhook HTTP listener, signed tarballs, hosted template registry.
- LLM judge: real judge wired (`judge-real.mjs`) but manual/credentialed runs only; CI smoke stays simulated
  by design, no real-credential exercise claimed; eval tokens remain N/D (`sin dato`). Second-task ablation (A2) still open.
- Follow-up (recommendation, not a measured blocker at `3dd64b4`): add an absolute floor for hub CPU-idle (§2).
- §6.4: DONE 2026-12-10 (see §1 row).
- Postponed scope: see `FUTURE.md`.

## 6. Assumptions exercised

- A1 (honest fakes) — held: GitHub publisher and (in smoke runs) the worker launcher are labeled fake at the
  same interfaces; nothing fake upgraded a claim. The live launcher is labeled plan-mode, not a sandbox.
- A2 (ceiling = weak evidence) — not exercised: no second-task ablation replication was run in this stage;
  the 8/8 evals-smoke ceiling in §2 remains weak evidence and no prune policy is taken from it.
- A3 (one writer per mission) — held: exactly one supervisor instance advanced the run at a time; fault (a)
  recreated rather than raced a second writer. Held-by-hub/writer gates exist for the concurrent case.
- A4 (stored values are contracts) — held at the original stage (no stored shapes changed then); this update
  changed only this report. Full suite at `ab9b7f0`: 743 pass / 1 skip (header).
- A5 (no silent model substitution) — held, and stressed: only `opencode/hy4-flash-free` was used live; the
  one fake fallback in attempt 1 was a harness bug (not model unavailability), was root-caused and re-run live,
  and attempt 1 evidence is preserved and labeled instead of being silently replaced.
- A6 (human gates are real) — held: no merge, publish-to-main, spend, or takeover occurred; the demo published
  only to an in-process fake counter for `local/demo` PR 1, and safety approvals remain the gate for risky actions.

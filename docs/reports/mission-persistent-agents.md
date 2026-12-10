# Mission persistent agents — closing stage report

- Work package: FINAL-DEMO-REPORT. Branch `feat/mission-core` @ `03022b1` (full `03022b1d6c585ae15d74c3ce9b1c683ba9e9fa86`), base baseline `8ce52a4`.
- Date: 2026-12-10. Machine: win32, AMD Ryzen 5 7535HS (12 logical), Node v24.22.3 (`evals/perf/baseline-8ce52a4.md`, `node --version`).
- Governing brief: `MISSION-PERSISTENT-AGENTS.md` (§1, §6–§11). §8 demo harness (outside repo, per brief):
  `%TEMP%\opencode\mission-demo\demo.mjs`; raw evidence `%TEMP%\opencode\mission-demo\results.json`
  (plus `artifacts/draft.md`, `artifacts/guide.md`); fake-mode smoke evidence `results-fake-smoke.json`.
- Verification at HEAD (this run): `npm test` — 668 tests, 667 pass, 1 skipped, 0 fail, 154894 ms;
  targeted invariants+faults+supervisor suites — 22/22 pass; `npm run evals:smoke` — exact 6/6, rubric 2/2, tokens unavailable;
  `npm run spec:validate` — 19/19; `npm run pack:check` — OK, 194 files. No commits/pushes were made by this stage.

## 1. Achieved

Core (§1/§6): persistent runs with launch receipts, idempotent delegation and shared publisher claim were
already on the base and are retained. Added and shipped:

| Item | Status | Evidence (pointer) |
|---|---|---|
| §6.1 mission supervisor (stateless, journal-derived) | FULL | `src/silka/mission-supervisor.mjs`, `test/mission-supervisor.test.mjs`, live demo §4 |
| §6.2 one-time decision gate | FULL | `persistent-runs.mjs acceptDecision`, `test/decision-gate.test.mjs` |
| §6.3 send-turn reservation | FULL | `test/send-reservation.test.mjs`, `run-connector.mjs reserveSendTurn` |
| §6.4 hub-revision on receipts | PARTIAL | No `hubRevision`-style serving-hub field exists on receipts (repo grep: 0 hits in `src/`); receipts do bind project/run/session/turn and record status/exitCode. `silka doctor` reports live hub health, but post-hoc diagnosis from state alone is incomplete. |
| §6.5 event-driven wake | FULL | `src/silka/watch-wake.mjs` (fs.watch on runs store, labeled 30 s safety-net fallback), `test/event-driven-wake.test.mjs` |

Features (§7, dependency order):

| § | Status | Shipped piece / gap |
|---|---|---|
| 7.1 multiplayer | PARTIAL | Presence, roles/grants, holder claim + takeover (`persistent-runs.mjs`, `test/multiplayer.test.mjs`). CRDT sync NOT-DONE: single-writer claims, no conflict-free merge. |
| 7.2 telemetry/traces | PARTIAL | Structured telemetry per run step + static flame-style HTML trace viewer (`telemetry.mjs`, `trace.mjs`, `evals/perf/trace-view.mjs`). Not a live-streaming viewer. |
| 7.3 evals | PARTIAL | Eval gate vs baseline + committed leaderboard (`evals/perf/compare.mjs`, `88dc476`). LLM judge runs fake-only in CI; tokens stay N/D with the fake model. |
| 7.4 time-travel | PARTIAL | Snapshot/fork/replay/diff over the journal (`run-snapshots.mjs`). No in-place edit of state/prompt before re-run. |
| 7.5 self-improving | FULL | Propose → eval-gated apply → rollback; edits touching evals/gates/promotion refused (`self-edit.mjs`; evaluate runner is injected library-side, bridge exposes propose/apply/rollback). |
| 7.6 spawning/swarms | FULL | Budgeted best-of-N variants with deterministic first-passing selection (`mission-supervisor.mjs` variantPass, `test/swarm-variants.test.mjs`); `SILKA_MAX_DEPTH` ceiling unchanged. |
| 7.7 shared memory | FULL | Run/project/shared facts with provenance (source run/event/hash), supersession, <1 KB run summary handoff (`memory.mjs`, `test/run-memory.test.mjs`). |
| 7.8 scheduler/triggers | PARTIAL | Fair multi-mission scheduler with cron/file-change/message triggers and backpressure (`mission-scheduler.mjs`). Inbound webhook HTTP listener NOT-DONE. |
| 7.9 connectors | PARTIAL | Registry with capability gates; built-ins are exactly `github` + `webhook` delivery (`connectors.mjs`). Chat (Slack/Discord/Telegram/WhatsApp), email, calendar, voice transports NOT-DONE beyond webhook+github. |
| 7.10 safety | PARTIAL | Policy gate + one-time approvals + audit telemetry (`safety-policy.mjs`). Isolation floor remains worktree + verified plan launcher; no microVM/container/WASM sandbox is claimed. |
| 7.11 budgets/routing/cache | FULL | Per-run budgets with durable pause, cheap-first routing escalation on verify failure, exact-hash semantic cache (`budget.mjs`, `routing.mjs`). |
| 7.12 dashboard/CLI | PARTIAL | CLI rack snapshot/halt/resume/talk (`rack-view.mjs`, `silka rack …`) over the pre-existing TUI base. Web dashboard NOT-DONE; voice interface NOT-DONE. |
| 7.13 distributed rack | PARTIAL | Packet sync: export/import/failover with single-writer epoch CAS (`run-sync.mjs`, CLI `silka runs sync …`). No network transport, no automatic placement or multi-host sync loop. |
| 7.14 A2A protocol | FULL | Versioned `silka-a2a` v1 envelope over the run journal with at-least-once delivery + idempotency (`a2a-protocol.mjs`); negotiation execution is library-only. |
| 7.15 packaging | PARTIAL | Declarative templates + local hash-verified registry publish/install/list (`templates.mjs`, `silka template …`, commits `03022b1`, `pack:check` OK). Signing is a hook only — no default verifier, no hosted registry. |

## 2. Numbers vs baseline `8ce52a4`

Source: committed `evals/perf/compare-102cf07.md` (baseline `8ce52a4` → current `102cf07`; no full compare was
re-run at `03022b1` in this stage, so HEAD-vs-baseline perf deltas beyond that compare are N/D). Gate threshold:
latency fails only on >25% median regression beyond an absolute floor; RAM/CPU fail on >25% relative (no absolute floor).

| Metric | Baseline 8ce52a4 | Current (102cf07 compare) | Verdict |
|---|---|---|---|
| Hub startup to ready | 2424.83 ms | 2421.04 ms (−0.16%) | PASS |
| Bridge startup | 729.87 ms | 697.26 ms (−4.47%) | PASS |
| Supervisor tick idle / busy | 3.77 / 6.29 ms | 3.78 / 6.34 ms (+0.27% / +0.79%) | PASS |
| Terminal observation `observeRuntime` / full status | 2.62 / 421.23 ms | 2.52 / 414.76 ms | PASS |
| Confirmed replay fast / locked | 0.26 / 2.45 ms | 0.25 / 2.31 ms | PASS |
| Hub working set idle / load | 144.24 / 207.33 MiB | 144.81 / 209.57 MiB | PASS |
| Hub CPU load | 62.32% | 69.49% (+11.51%) | PASS |
| Hub CPU idle | 8.80% | 13.25% (+50.57%) | FAIL in that compare run |
| Install size / tracked repo | 98.74 MiB / 3.46 MiB | 98.74 MiB / 3.87 MiB | REPORT (not gated) |
| Tokens per eval smoke case | N/D | N/D | SKIP (fake model reports no usage; never estimated) |

CPU-idle story: the 13.25% FAIL above is the compare-run outlier. A resources-only re-run at `102cf07`
(`evals/perf/baseline-102cf07.md`) measured 10.28% idle, and the three stage re-runs supplied in this work
package measured 6.54% / 7.19% / 8.36% against the 8.80% baseline — the regression was **not reproduced**.
Because the gate threshold is relative-only, a single noisy idle window can fail the gate; recommend an
absolute floor for CPU-idle as a follow-up. Targets honestly missed in §2.2: no 100× claim is made for hub
startup, ticks, or observation at HEAD (medians above are within noise of baseline); idle CPU is not near zero.

Live-demo timings (this stage, `results.json`): preflight direct probe 10190 ms (exit 0, text `ok`);
hub ready 2451 ms (ephemeral port 54354, pid 29384); CP1 worker 20652 ms and CP2 worker 21303 ms
(launcher invocation → result, §4); whole harness 67547 ms including preflight and 53 supervisor passes.

## 3. Invariants status

Property/fault suites: `test/run-invariants.test.mjs` (P1: 200 seeded interleavings; Inv3: 32 seeds;
Inv4: 150 seeds; Inv5: 64 seeds; Inv6/P6: 32 duplicate-call sequences) and
`test/run-fault-injection.test.mjs` (kill/reorder/duplicate/slow/corrupt-state faults), plus
`test/mission-supervisor.test.mjs`. Targeted re-run this stage: 22/22 pass (66227 ms), full suite 667 pass / 1 skip.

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
- Honest caveat: delegation status reported `structured:false`, files/tests `[]` for both checkpoints because
  each worker prefaced its JSON with a prose sentence, which `parseResult` does not extract. The JSON bodies
  themselves were accurate (file roles and parcel names/statuses match `data/items.json`); the harness saved
  the returned text verbatim as the artifacts above. Cleanup: only demo pids killed, port 54354 verified closed,
  runtime token file removed, work dir removed (`workRemoved:true`); both checkouts untouched.

## 5. Left / blockers

- Upstream exitCode/token visibility: agent-rack `getInfo` still often reports `null` exitCode (brief §9);
  this demo's receipts did record exitCode 0, but CP token usage was not captured (N/D, never estimated).
- Structured-result extraction: a prose preamble makes `parseResult` miss the worker's JSON (§4 caveat).
  Smallest next step: extract the first balanced JSON object in `delegation.mjs parseResult`, with a regression test.
- No real network transport for distributed sync (packet files only), no multi-host placement, no inbound
  webhook HTTP listener, no web dashboard, no CRDT merge, no default template signature verifier.
- LLM judge in CI is fake-only; eval tokens remain N/D (`sin dato`). Second-task ablation replication (A2) still open.
- Perf gate: add an absolute floor for hub CPU-idle so one noisy window cannot fail the gate (§2).
- §6.4: persist serving hub identity/revision on receipts for post-hoc diagnosis from state alone.

## 6. Assumptions exercised

- A1 (honest fakes) — held: GitHub publisher and (in smoke runs) the worker launcher are labeled fake at the
  same interfaces; nothing fake upgraded a claim. The live launcher is labeled plan-mode, not a sandbox.
- A2 (ceiling = weak evidence) — not exercised: no second-task ablation replication was run in this stage;
  the 8/8 evals-smoke ceiling in §2 remains weak evidence and no prune policy is taken from it.
- A3 (one writer per mission) — held: exactly one supervisor instance advanced the run at a time; fault (a)
  recreated rather than raced a second writer. Held-by-hub/writer gates exist for the concurrent case.
- A4 (stored values are contracts) — held: this stage changed no stored shapes; full suite incl. contract
  tests stayed green (667 pass / 1 skip).
- A5 (no silent model substitution) — held, and stressed: only `opencode/hy4-flash-free` was used live; the
  one fake fallback in attempt 1 was a harness bug (not model unavailability), was root-caused and re-run live,
  and attempt 1 evidence is preserved and labeled instead of being silently replaced.
- A6 (human gates are real) — held: no merge, publish-to-main, spend, or takeover occurred; the demo published
  only to an in-process fake counter for `local/demo` PR 1, and safety approvals remain the gate for risky actions.

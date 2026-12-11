# Triage branch A — evidence table: what measured value proves (8ce52a4 → 5026656)

- Package: TRIAGE-A-EVIDENCE (evidence only; no code changed by this package except this report and the
  `node evals/perf/compare.mjs` artifacts listed in §(a)).
- Worktree/branch: `triage/a-evidence`, HEAD `502665667d88e1c6dd1c828b39be2c3c500bc997` (short `5026656`), clean at start.
- Host: Windows (win32), Node per `evals/perf/baseline-5026656.md` (machine line in that artifact).
- Rule applied literally: **no number and no test in a row ⇒ UNPROVEN**. A test suite passing is test
  evidence, not a performance measurement; perf/token/latency claims below cite a committed artifact path
  with exact numbers, or are marked UNPROVEN. No numbers were invented; where a figure is a code constant
  rather than an artifact measurement, it is labeled "code-derived".

## Re-measured totals (integrator numbers re-measured, not trusted)

Method: `git ls-tree -r <rev> -- src`, line count = `str.splitlines()` per blob (matches `wc -l`-style
counting of final lines without trailing newline as one line).

| Quantity | Integrator claim | Re-measured here | Note |
|---|---|---|---|
| Commits `8ce52a4..5026656` | 37 | **37** (`git rev-list --count`) | agrees |
| `src/` `.mjs` splitlines at `8ce52a4` | 19086 | **19086** (159 files) | agrees |
| `src/` `.mjs` splitlines at `5026656` | 34189 | **34189** (178 files) | agrees; growth **+15103** `.mjs` lines |
| `src/` all-files splitlines | — | 19701 (161 files) → 36566 (180 files) | non-`.mjs` = JSON/assets |
| `persistent-runs.mjs` at `8ce52a4` | 365 | **368 splitlines** | integrator counted non-empty lines for this file |
| `persistent-runs.mjs` at `5026656` | 3995 | **4009 splitlines; 3995 non-empty** | growth +3641 splitlines (shared-file total, attributed per row below) |
| `src/silka/context/` | 10 files, 347 lines | **10 files, 347 splitlines at both revs** | untouched by this branch; not branch growth |

Branch-wide diff (for scale): `git diff 8ce52a4 5026656` = +40820 / −126 lines all paths;
`src/` subset = +16975 / −110 (numstat adds include in-place edits, so this exceeds net `.mjs` growth).

## How the feature list was derived (merge scheme)

Source lists: (1) all 37 commit subjects in `8ce52a4..5026656`; (2) `MISSION-PERSISTENT-AGENTS.md` §6
core items 1–5; (3) §7 items 1–15. Merges made (stated so the table can be audited):

- **§6 split into 5 rows** (supervisor, decision gate, send-turn reservation, hub-revision, wake).
  `acceptDecision` (persistent-runs.mjs:2771) and `reserveSendTurn` (persistent-runs.mjs:1173) are
  separate methods in the same commit `36ab8a7`, so they are **separate rows**. §6.4 hub-revision gets
  its own row with 0 lines because the mission closing report (`docs/reports/mission-persistent-agents.md:23`)
  records it PARTIAL and a fresh grep this session confirms 0 hits for `hubRevision|silkaSha|servingHub` in `src/`.
- **§7.8 split** into scheduler (row 12) and event-driven wake (row 5, which is §6.5 landed inside §7.8's commit).
- **§7.2 split** into telemetry emission (row 6) and static trace viewer (row 7).
- **§7.3 split** into perf gate/leaderboard tooling (row 10) and LLM judge (row 11).
- **§7.9 split** into connector registry core (row 16) and chat/voice adapters (row 17).
- **§7.12 split** into rack-view CLI (row 20) and static web dashboard (row 21).
- **§7.13 split** into sync core (row 22), sync transport HTTP/TLS (row 23), autosync convergence loop (row 24).
- **§7.15 merged** templates+registry (`03022b1`) and Ed25519 signing (`c39dea5`) into one row (26):
  signing is an extension of the same publish/install surface (`templates.mjs` imports `release-signing.mjs:31`).
- **Folded, no separate row:** docs commits `07721ae` (mission closing report), `849703d` (the mission
  brief itself) and `5026656` (report refresh) are documentation, 0 `src/` lines; hygiene/fixture commits
  `209f975`, `169b887`, `3dd64b4`, `ab9b7f0` (fake-token allowlists) are folded into rows 22–24;
  perf re-measurement commits `27b2248`, `5c3fc5a` are folded into rows 10/22/23 as measurement artifacts.
- **Test-only and fix commits get rows** because they are in the log: invariants/fault suites `308391d`
  (row 27) and the delegation structured-extraction fix `4af8dd8` (row 28).
- §7 items only partially landed keep their shipped slice as the row purpose, with the unshipped remainder
  named in §(b)/row notes (e.g. no CRDT for §7.1, no microVM for §7.10, no hosted registry for §7.15 —
  per `docs/reports/mission-persistent-agents.md:28-44`, re-verified against code where cited in §(b)).

**Line attribution method (applies to the whole table).** "Lines" = `src/` lines added/deleted from
`git show --numstat <commit>` summed over the row's owning commits, filtered to `src/` (includes
`run-tools-v2.json` contract additions under `src/`; test/eval lines stated separately only where the
row is test/eval-only). `persistent-runs.mjs` is shared: each row cites that file's exact per-commit
numstat delta as `PR +a/−d`, and where a readable section exists at HEAD (section comments at
persistent-runs.mjs:37,45,53,68,100,198,391,473,499,539,828,840,903,1815,2114,3262) the growth is
attributed to that section's feature; residual cross-cutting plumbing (tx/open/evidence plumbing) is
marked shared/unattributed. For `36ab8a7` the hunks were counted directly: `reserveSendTurn` hunk +11,
`acceptDecision` hunk +46, evidence-surface hunk +8, `sha256Hex` +1 (decision gate = 46+8+1 = 55 readable
lines), remaining +4/−5 shared followup/reply plumbing unattributed. Later growth of
`mission-supervisor.mjs` is attributed to the owning feature row of that commit, not to row 1.

**Verdict definitions used (exactly the brief's):**
`KEEP-DEFAULT` only for supervisor / decision gate / turn reservation / event-driven wake and only with
before/after numbers; `FLAG-OFF-CANDIDATE` = has tests and some measured value but not default-path
eligible; `UNPROVEN` = no measurement or no test; `DELETE-CANDIDATE` = audit-covered as dead/duplicated.
Sub-metric gaps inside keep-four rows are marked UNPROVEN in §(a) with the exact measuring script/command
even where the row verdict is KEEP-DEFAULT on its headline reliability/perf-gate numbers.

## Evidence table

| # | Feature | Purpose (one clause) | Commits | Lines added (`src/`, method above) | Test evidence (file — names) | Measured value (artifact + exact numbers, or UNPROVEN) | Verdict (reasoning cites row evidence) |
|---|---|---|---|---|---|---|---|
| 1 | Mission supervisor (§6.1) | One stateless loop per run advancing delegate→observe→publish→decision→verify from the journal | `36ab8a7` (core; later supervisor touches attributed to owning rows) | `mission-supervisor.mjs` +314 dedicated in `36ab8a7`; file is 1182 lines at HEAD after later feature sections; commit total src +626/−10 | `test/mission-supervisor.test.mjs` (6): demo 3-checkpoint survives restart/replay/concurrent publish; concurrent passes exactly one session/checkpoint; final verification failure terminal; default verifier artifact hash; watch loop injected sleep/once; watchMission profile wiring. This session: 6/6 pass (see §(a)) | `evals/perf/compare-5026656.md` (fresh this session): supervisor tick idle 3.77→3.81 ms (+1.06%), busy 6.29→6.38 ms (+1.43%), PASS; hub startup 2424.83→2397.90 ms, bridge 729.87→678.51 ms, PASS. **Caveat:** `evals/perf/baseline.mjs:515` measures `superviseTasksOnce` (pre-existing hub task supervisor), NOT `superviseMissionPass` — mission pass latency itself has no artifact (UNPROVEN sub-metric, §(a)). Demo counts: `docs/reports/mission-persistent-agents.md:128` delegate calls CP1=1, CP2=1 | **KEEP-DEFAULT** — eligible; 6/6 tests pass this session; before/after gate numbers exist and PASS at both `3dd64b4` and fresh `5026656`; mission-pass latency gap marked UNPROVEN in §(a), not hidden |
| 2 | One-time decision gate `acceptDecision` (§6.2) | Accept exactly one coordinator decision per receipt under the store lock, replay-safe | `36ab8a7` | persistent-runs readable section 55 lines (hunk +46, evidence surface +8, `sha256Hex` +1); PR commit delta +70/−5 shared | `test/decision-gate.test.mjs` (8): T1 accepted once exact binding; T2 identical replay same event ±operation id; T3 different payload E_CONFLICT zero writes; T4 binding/shape fail typed zero writes; T5 concurrent accepts exactly one; T6 evidence surfaces acceptance; T7 bridge tool + `_meta`; redacted storage. This session: 8/8 pass | Reliability numbers: demo `docs/reports/mission-persistent-agents.md:122-127` first accept `alreadyAccepted:false`, replay `alreadyAccepted:true` same event id, CP2 delegate calls unchanged on replay; invariants seed counts in row 27. Latency/tokens: **UNPROVEN** — no perf artifact isolates `acceptDecision` cost (whole-file tx cost is in §(c)) | **KEEP-DEFAULT** — eligible; distinct method at persistent-runs.mjs:2771; 8/8 tests + demo exactly-once counts are the before/after reliability numbers (base had manual consumption, MISSION §9); perf sub-metric UNPROVEN in §(a) |
| 3 | Send-turn reservation `reserveSendTurn` (§6.3) | Bind every follow-up send to its exact (run, session, turn) before dispatch | `36ab8a7` | readable hunk +11 lines in persistent-runs.mjs (method at :1173); +2/−3 followup-target mapping shared/unattributed | `test/send-reservation.test.mjs` (6): T1 turn1+turn2 each publish exactly once; T2 duplicate send fails closed one reservation/dispatch; T3 plain send zero followup rows; T4 stale turn fails closed; replyWorker resumes exactly once; bridge run-bound only. This session: 6/6 pass | Before/after reliability: base gap recorded at `MISSION-PERSISTENT-AGENTS.md:305` (arm B turns 2–3 published 0) vs T1 exactly-once ×2 and demo CP2 publish=1 (`docs/reports/mission-persistent-agents.md:128`). Latency: **UNPROVEN**, no artifact | **KEEP-DEFAULT** — eligible; distinct method at persistent-runs.mjs:1173 wired in run-connector.mjs:73-76; 6/6 tests + recorded before (0 publishes) / after (exactly 1) numbers |
| 4 | Hub-revision observability (§6.4) | Persist serving hub identity/revision on receipts for post-hoc diagnosis | — (attempted in core scope, not shipped) | 0 new lines; grep `hubRevision\|silkaSha\|servingHub` in `src/` = 0 hits (re-run this session) | NONE | UNPROVEN | **UNPROVEN** — no test, no measurement, and no code: `docs/reports/mission-persistent-agents.md:23` already records PARTIAL (writer identity exists on run/packet, not on receipts) |
| 5 | Event-driven wake (§6.5 → §7.8 wake) | Replace the 1.5 s follow-up poll with store-event wake plus labeled fallback | `1679787` | src +461/−55: `watch-wake.mjs` +173 dedicated; supervisor +137/−35; run-followup +98/−16; PR +49/−3; telemetry +4/−1 | `test/event-driven-wake.test.mjs` (10): gate coalescing; subscribers only after committed write; T1 idle silence zero passes, fallback armed 30 s; T2 wake without timers; T3 no lost wakeup; T4 fallback pickup marker; T5 `--once`/reconnect semantics; supervisor.watch gate wake; watchMission abort; T6 cross-process fs.watch child mutation. This session: 10/10 pass | Before/after **code-derived** numbers (not an artifact measurement): base `8ce52a4` run-followup.mjs:92 `await delay(1500)` = 40 idle passes/min/watcher; HEAD `FALLBACK_POLL_MS=30000` (watch-wake.mjs:32) + fs.watch debounce 25 ms (watch-wake.mjs:114,138-140) = ≤2 fallback passes/min idle + event passes only on mutation; T1 asserts zero idle passes beyond initial. Wake-latency ms in an artifact: **UNPROVEN** (§(a) gives the measuring harness) | **KEEP-DEFAULT** — eligible; 10/10 tests; headline before/after cadence numbers are exact code constants at both revs (1500 ms poll → 25 ms debounce / 30 s fallback); latency-ms sub-metric UNPROVEN in §(a) |
| 6 | Structured telemetry (§7.2 emission) | Emit one sanitized event per run step to an opt-in sink, no-op by default | `8c9de8b` | src +513/−45: `telemetry.mjs` +239 dedicated; PR +106/−22 shared; supervisor/project-completion/run-followup/cli wiring | `test/telemetry.test.mjs` (6): T1 lifecycle sequence ids/durations/no bodies; T2 no-op sink results unchanged; T3 throwing sink never breaks ops; T4 JSONL appends parseable redacted lines; T5 replay vs duplicate distinct events; pending/terminal + send replay outcomes | UNPROVEN — no timing/token artifact isolates telemetry; T2 is a functional unchanged-results assertion, not a number. Bundle-level startup PASS in compare-5026656 does not isolate it (sink is off unless configured, run-connector.mjs:52-54) | **UNPROVEN** — tests exist but no measurement; default sink is a shared no-op emitter (telemetry.mjs:160-164,242-243) so cost claim is code-read, not measured |
| 7 | Static trace viewer (§7.2 viewer) | Assemble telemetry JSONL into a deterministic self-contained HTML trace page | `02e5617` | src +405 (`trace.mjs`); plus `evals/perf/trace-view.mjs` CLI (+111 evals lines in commit) | `test/trace-view.test.mjs` (7): T1 interleaved runs→ordered traces; T1b session bucketing; T2 cost aggregation hand-checked; T3 escaping/no externals/byte-deterministic; T4 >200-step collapse; T5 garbage input valid output; CLI file/stdin/usage | UNPROVEN — no artifact measures render time/size on a real stream; T3 determinism is functional evidence only | **UNPROVEN** — tested, never measured; not on any boot path (§(b)) so no cost was proven either way |
| 8 | Swarm variants / best-of-N (§7.6) | Spawn N budgeted sibling variants per checkpoint, deterministic first-passing winner | `2905c62` | src +723/−13: PR +256 (variant section, persistent-runs.mjs:45,828); supervisor +225/−9; tools JSON +210 | `test/swarm-variants.test.mjs` (5): T1 N distinct deterministic sessions restart-stable; T2 budget exhaustion blocks sends; T3 lowest passing winner once + telemetry; T4 concurrent passes exactly N; T5 plain paths unchanged/depth gate/wall budget | UNPROVEN — no artifact reports tokens/time saved vs single-shot or win-rate; T1/T4 are count assertions, not value measurements | **UNPROVEN** — tests prove mechanics, nothing measures whether best-of-N improves outcomes or cost |
| 9 | Shared run memory (§7.7) | Run/project facts with provenance + supersession + <1 KB deterministic summary | `102cf07` | src +769/−1: PR +494/−1 (memory section persistent-runs.mjs:100-192 helpers, methods :2896+); tools JSON +216 | `test/run-memory.test.mjs` (8): T1 rank/provenance/foreign-invisible; T2 provenance roundtrip; T3 deterministic idempotent summary supersedes; T4 superseded stays resolvable; T5 crash-window dangling both directions; T6 broken ledger fail-closed; T6 supervisor memory failure non-blocking; T7 MCP closed schemas | UNPROVEN — summary size cap is a constant (`RUN_MEMORY_SUMMARY_MAX_BYTES=1024`, persistent-runs.mjs:113), not a measured token saving; no eval compares outcomes with/without memory | **UNPROVEN** — well tested incl. crash window, zero measured value numbers |
| 10 | Evals perf gate + leaderboard (§7.3 gate) | Gate optimizations against committed baseline-8ce52a4; publish measured leaderboard | `88dc476` (+ artifacts `27b2248`, `5c3fc5a`) | src +0; evals +1493 in `88dc476` (`compare.mjs`, `baseline.mjs` sections, `leaderboard.mjs`) | `test/evals-perf-compare.test.mjs` (8): within-noise not flagged; >25%+floor flagged (both floor tiers); N/D skipped never failed; RAM/CPU relative-only; install size REPORT; configurable thresholds | **Measured:** `evals/perf/compare-102cf07.json` verdict FAIL (PASS 11/FAIL 1/SKIP 1/REPORT 2; hub CPU idle 8.80%→13.25%, +50.57% FAIL — the gate firing); `evals/perf/compare-3dd64b4.md` PASS 12/0/1/2; fresh `evals/perf/compare-5026656.md` PASS 12/0/1/2 this session (hub −1.11%, bridge −7.04%, tokens SKIP N/D both sides). Tokens: `sin dato` in every artifact, never estimated | **FLAG-OFF-CANDIDATE** — has tests and repeated measured gate outcomes with numbers, but it is CI/manual tooling (`node evals/perf/compare.mjs`), never default runtime; committed `baseline-102cf07`/`compare-102cf07`/`leaderboard.md` are stale (last generated at `102cf07`) — delete-candidate **artifacts**, feature itself kept behind explicit invocation |
| 11 | Real LLM judge (§7.3 judge) | Optional real-model judge composed behind deterministic checks (judge pass never overrides exact fail) | `194f8c9` | src +0; evals +454 (`evals/lib/judge-real.mjs`), runner wiring | `test/evals-judge.test.mjs` (12): adapter happy path + usage-as-reported; unparsable→typed unavailable; runner failure = case failure; deterministic supremacy; injection containment; secret redaction/bounds; `--judge claude` preflight; default simulated; env-secret hygiene; T7 cost honesty per case; timeout typed | UNPROVEN — every exercising test uses a fake exec; tokens per case N/D in all baseline artifacts; `docs/reports/mission-persistent-agents.md:32` states real judge unexercised with real credentials by design. No real-judge latency/token number exists | **UNPROVEN** — adapter logic tested with fakes only; the measured-value cell is empty for any real run |
| 12 | Multi-mission scheduler (§7.8) | Fair priority scheduling, cron/file/message triggers, backpressure over many missions | `33f9cab` | src +1339/−6: `mission-scheduler.mjs` +705, config +187, PR +147/−2 (scheduler section persistent-runs.mjs:198); tools JSON +143 | `test/mission-scheduler.test.mjs` (13): T1 priority no starvation; T2 round-robin fairness + aging cap; T3 backpressure maxConcurrent + capacity; T4 cron pure+integration; T5/T5b file-change trigger; T6 restart no double effects; config validation; legacy seeding; single-gate watch; peek writes nothing | UNPROVEN — fairness/backpressure asserted functionally over 3–6 ticks; no artifact measures throughput, trigger latency, or idle cost of `watchMissions` vs per-mission loops | **UNPROVEN** — mechanics proven by 13 tests, value (missions/min, wake cost) never measured |
| 13 | Multiplayer presence/roles/takeover (§7.1) | Presence heartbeats, per-run role grants, CAS holder takeover on the shared journal | `5ef7de6` | src +727/−13: PR +413/−8 (multiplayer sections persistent-runs.mjs:53,391,1815); tools JSON +224 | `test/multiplayer.test.mjs` (9): T1 presence TTL/meta/foreign; T2 legacy mode unchanged; T3 enforced role matrix seeded owner; T4 takeover CAS zero-write denial; T5 concurrent takeover one winner; T6/T6b supervisor+scheduler held interplay; T7 telemetry transitions; T8 bridge meta claim | UNPROVEN — no artifact measures multi-user contention cost or benefit; §7.1 CRDT sync explicitly not done (persistent-runs.mjs:56-58: single file-lock writer, one host) | **UNPROVEN** — tested coordination metadata over one store; neither measured value nor the §7.1 sync engine exists to measure |
| 14 | Snapshot/fork/replay (§7.4) | Prefix snapshots, fork with remapped ids, deterministic replay + diff over the journal | `c20e425` | src +973/−1: `run-snapshots.mjs` +408; PR +153 (time-travel section persistent-runs.mjs:2114); tools JSON +383 | `test/run-snapshots.test.mjs` (7): T1 prefix property + hash; T2 fork independence/provenance/hash equality; T3 replay determinism JSON round-trip; T4 diff divergent ids no text leak; T5 corrective fork settles cp0 on fork only; T6 coordinator auth/grants carried; T7 MCP closed tools | UNPROVEN — T1/T3 are property assertions (hash equality), not timings; no artifact measures snapshot/replay latency vs journal size (sync-transport import medians in row 22 are the nearest proxy and do not isolate replay) | **UNPROVEN** — correctness properties tested, performance/value unmeasured |
| 15 | Self-edit gating (§7.5) | Propose→eval-gate→apply own prompt/tool config, versioned with rollback; evals/gates untouchable | `da2691e` | src +1023/−10: PR +622/−1 (self-edit section persistent-runs.mjs:539,3262); `self-edit.mjs` +206; tools JSON +137 | `test/self-edit.test.mjs` (10): T1 happy path byte-identical rollback; T2 exact-fail beats judge-pass rejected; T3 evals/gate targets E_POLICY zero writes; T4 drift E_CONFLICT; T5 auto-rollback on score drop; T6 parallel evaluate/apply once; T7 role matrix + system evaluate; T8 file-backed targets; T9 version chain; T10 default fake-model runner no side effects | UNPROVEN — T10 default runner is the fake model; no artifact shows a self-edit improving any eval score on a real suite. Also evaluate is **not reachable via MCP**: run-connector exposes propose/list/apply/rollback only and injects no candidate-aware runner (run-connector.mjs:82-85) | **UNPROVEN** — gate logic tested in-process; zero measured improvement, and the evaluation leg is library-only in production wiring |
| 16 | Connector registry + capability gates (§7.9 core) | Registry-resolved delivery (github/webhook/custom) with capability checks and exactly-once claims | `8858357` | src +750/−29: `connectors.mjs` +541; run-followup +99/−17; PR +12/−3 | `test/connectors.test.mjs` (9): T1 github delegates to publisher semantics; T2 webhook end-to-end exactly once; T3 racing passes one send; T4 ambiguous claim fail-closed; T5 config compat/defaults/URL rules; unknown id typed unresolved; T6 crash-after-accept reconcile via find; webhook transport only behind injected fetch, env auth; string receipt ids | UNPROVEN — no artifact measures delivery latency/reliability vs the pre-registry `githubCompletionPublisher` path; webhook real transport runs only behind injected fetch in tests, env token read at publish (connectors.mjs:311) | **UNPROVEN** — exactly-once mechanics tested; comparative value never measured |
| 17 | Chat/voice connectors (§7.9/§7.12 voice) | Deliver opaque markers to chat channels and speak signal-only utterances via voice | `03f273c` | src +577/−34: `connectors.mjs` +545/−14 (chat/voice adapters) | `test/chat-voice-connectors.test.mjs` (11): registry order/capabilities; T1 chat marker exactly once; T2 racing passes; T3 ambiguous-claim posture ±find; T4 voice signal-only utterance; deterministic derivation; T5 inbound transcriber validate→send; T6 config/env-token gate; typed transport errors; watchRunFollowups opts passthrough | UNPROVEN — no real chat/voice provider exists in the tree: without injected `send`/`speak`, delivery throws `E_CONNECTOR_TRANSPORT` (connectors.mjs:763,893-894); CLI exposes no chat/voice wiring (only library `opts.chat/voice` at mission-supervisor.mjs:1072). No number can exist | **UNPROVEN** — adapter logic tested against injected fakes; production transports are operator-injected plumbing with zero measured deliveries |
| 18 | Safety policy + one-time approvals (§7.10 approvals slice) | Policy-gate risky actions; one-time human approvals consumed atomically before dispatch | `fc10694` | src +766/−5: `safety-policy.mjs` +273; PR +265 (approvals section persistent-runs.mjs:68,499); tools JSON +119 | `test/safety-policy.test.mjs` (6): T1 policy matrix honest labeling; T2 block→approve→proceed one-time; T3 cross-project/run isolation, expiry/denial, editor cannot approve; T4 audit telemetry codes-only redacted; T5 read-only delegations identical outcomes ±guard; T6 MCP wiring | UNPROVEN — T5 asserts identical outcomes (functional), no artifact measures blocked-action counts in real use or latency added per dispatch. Isolation floor remains worktree+plan launcher; no microVM/container/WASM shipped (mission report :39) | **UNPROVEN** — approval mechanics thoroughly tested, safety value in deployment unmeasured |
| 19 | Budgets + model escalation + semantic cache (§7.11) | Per-run turn/wall/token budgets with durable pause; cheap-first escalation on verify failure; exact-hash result cache | `b46fc27` | src +967/−50: `budget.mjs` +182; PR +275/−5 (budget section persistent-runs.mjs:840,1507,1673); supervisor +233/−21; `routing.mjs` +16/−3 (pre-existing file) | `test/budget.test.mjs` (10): T0 field-named validation + clamp; T1 durably pauses before 3rd delegate, raise resumes; T1b wall/token honesty; T2 all-null usage unmeasurable never paused/fabricated; T3/T3b escalation clamp+bounds; T4/T4b cache hit skips launch, failures never cached; T5 over-budget exactly-once pause zero dispatch; scheduler budget backpressure | UNPROVEN — tokens are N/D (`sin dato`) in every baseline/compare artifact (fake model reports no usage), so token-budget value and escalation savings have **no number anywhere**; cache hit-rate unmeasured | **UNPROVEN** — budget mechanics tested incl. honesty invariants; the headline value (spend saved) is precisely the quantity every artifact reports as N/D |
| 20 | Rack view CLI (§7.12 CLI) | One snapshot of every mission (state/load/spend/traces) plus durable halt/resume | `19e153d` | src +1046/−1: `rack-view.mjs` +904; PR +66 (halt section persistent-runs.mjs:1576); cli +9 | `test/rack-view.test.mjs` (10): T1/T1b/T1c/T1d snapshot shape/ordering/foreign exclusion/token honesty; T2 halt stops advancement durably, resume advances, viewer rejected; T3/T3b CLI json/table/kill/resume/talk; arg rejection; T4/T4b watch re-render counts + labeled fallback | UNPROVEN — no artifact measures snapshot latency vs mission count (dashboard T5 in row 21 is the only render timing anywhere, test-internal) | **UNPROVEN** — view correctness + halt durability tested; cost/scaling unmeasured |
| 21 | Rack web dashboard (§7.12 web) | Static loopback-only HTML dashboard regenerated per request from the live snapshot | `ffdebca` | src +426/−10: `rack-dashboard.mjs` +347; rack-view +77/−10 | `test/rack-dashboard.test.mjs` (7): T1 render chips/tokens-never-0/no externals; T1b escaping; T2 byte-determinism; T3 serve fresh-per-GET/healthz/404/405/port-free/non-loopback refused; T3b/T3c CLI html/serve/abort; **T5 perf smoke: 50-mission render measured and printed (generous bound only)** | UNPROVEN (weakest form) — T5 prints a median to the test log (rack-dashboard.test.mjs:295,341) but commits no artifact and asserts only a generous bound; no number survives in the repo | **UNPROVEN** — a printed-but-unrecorded timing is not measured value under this package's rule |
| 22 | Distributed sync core (§7.13 core) | Packet export/import with canonical-prefix merge, tamper refusal, single-writer epoch failover | `d11c8b5` | src +1416/−15: PR +777/−14 (sync validation persistent-runs.mjs:903-1125, import :2372, failover :2696); `run-sync.mjs` +392; run-connector +173 | `test/run-sync.test.mjs` (11): T1 roundtrip+failover continues exactly once; T2 divergence E_CONFLICT zero writes; T3 split-brain held-by-node; T4 failover recovery/stale epoch; T5/T5b idempotent import + tamper refusal; T6/T6b roles/node-holder; legacy no-nodeId unchanged; CLI + MCP extras | **Measured:** `evals/perf/sync-transport-3dd64b4.md` failover arm (n=30): local `failoverRun` median 8.08 ms vs remote HTTP 22.11 ms (ratio 2.7364) vs HTTPS 24.07 ms; import cost inside transport arms: 10-event file arm 13.3 ms, 100-event 35.12 ms, 500-event 71.02 ms (packet 329,849 B at 500). Caveat in artifact: in-process loopback only, does not generalize cross-host | **FLAG-OFF-CANDIDATE** — tests + committed medians exist, but sync is explicit-command/token-gated surface (see §(b)), not default-path eligible; loopback-only numbers cannot justify default-on |
| 23 | Sync transport HTTP + TLS (§7.13 transport) | Move packets over authenticated loopback HTTP, and TLS (incl. mTLS) beyond loopback | `387f6c4`, `d4b5631` (+ hygiene `209f975`) | src gross +1082/−91 across both commits: `run-sync-server.mjs` +500 then +240/−59; `run-sync.mjs` +203/−10 then +76/−11 | `test/run-sync-network.test.mjs` (6): T1 two-process HTTP roundtrip; T3 MITM tamper refused; T4 divergence/stale failover over wire; T5 non-loopback/413/400/404 zero writes; timeout typed; MCP extras token-env-only. `test/run-sync-tls.test.mjs` (5): T1 LAN-IP HTTPS two-process; T2 plaintext/non-loopback refusals; T3 broken TLS zero-listen/byte-identical; T4 mTLS; MCP TLS CA env | **Measured:** `evals/perf/sync-transport-209f975.md` (n=30/shape): 10ev network 15.37 ms vs file 15 ms (noise); 100ev 24.42 vs 36 ms (−32.17%); 500ev 59.54 vs 72.73 ms (−18.14%). `evals/perf/sync-transport-3dd64b4.md` adds HTTPS: 100ev https 23.21 ms (https/http ratio 0.9443, noise band); failover https/http 24.07/22.11 ms. Artifact caveat: in-process loopback, new TLS connection per request, no LAN/WAN figure | **FLAG-OFF-CANDIDATE** — the best-measured feature in the branch (paired medians, wire bytes, p95), but transport only activates on explicit serve/watch/fetch with `SILKA_SYNC_TOKEN`; not default eligible |
| 24 | Autosync convergence loop (§7.13 loop) | Continuously push-then-fetch tracked runs on store wake until journals converge | `e62f8a2`, `653f01c` (+ hygiene `169b887`, token-assignment fixes `3dd64b4`, `ab9b7f0`) | src gross +1002/−83: `run-sync-loop.mjs` +628 then +236/−65; `run-sync.mjs` +120/−13 | `test/run-sync-autosync.test.mjs` (7): T2 idle silence fallback-only; T3 divergence surfaces once zero writes; T4 wrong-token unauthorized zero imports, rotation recovers; T5/T5b stop/start + stop-in-flight zero post-stop writes; CLI watch token refusal + abort; push idempotence. `test/run-sync-autosync-net.test.mjs` (3): T2 idle silence over network; T4b capped exponential backoff via gate; CLI HTTPS watch converges, no token in startup line | UNPROVEN — idle/backoff asserted functionally (counts/timer arms); no artifact measures convergence latency, bytes, or passes/hour for the loop itself (row 23 measures single packet fetch/import, a component) | **UNPROVEN** — loop semantics tested incl. divergence fail-closed, loop-level value never measured; also allocates an fs.watch + fallback timer whenever started (§(b)) |
| 25 | Agent-to-agent protocol (§7.14) | Versioned `silka-a2a` v1 offer/accept/result envelope over the run journal with idempotent delivery | `9801284` | src +752: `a2a-protocol.mjs` +698; run-connector +54; spec `openspec/specs/agent-protocol/spec.md` | `test/a2a-protocol.test.mjs` (8): T1 discovery capabilities/TTL; T2 delegate→accept→execute→result exactly one launch; T3 reject/expiry never launch; T4 duplicate/stale-cursor dedupe; T5 version/kind refusal + secret redaction; T2b question/decision wrapping; T6 cross-node sync roundtrip one launch; T7 MCP extras closed schemas | UNPROVEN — no artifact measures inter-agent latency, negotiation rounds, or delivery under the protocol vs direct `silka_run_send` | **UNPROVEN** — protocol mechanics + cross-node exactly-once tested; value unmeasured; negotiation execution is library-only (mission report :43) |
| 26 | Templates + local registry + Ed25519 signing (§7.15 local scope) | Publish/install declarative agent templates by hash from a local registry, optionally signature-verified | `03022b1`, `c39dea5` | src gross +979/−40: `templates.mjs` +542 then +160/−38; `release-signing.mjs` +265; cli +8/+4 | `test/templates.test.mjs` (7): T1 publish/install roundtrip loaders accept; T2 one-byte tamper refused zero writes; T3 traversal/unknown/oversize E_INPUT; T4 idempotent/force/version select; T5 pack files allowlist; T6 signature hook refusal; CLI roundtrip. `test/release-signing.test.mjs` (7): PEM round-trip/fingerprint; T1 verify roundtrip; T2 forgery refusals; T3 revocation; T4 wrong-key publish refused; T5 CLI keygen/sign/install; T6 unsigned legacy unchanged | UNPROVEN — zero installs in any artifact; pack dry-run and tamper refusals are functional. Hosted registry and signed tarballs not done (mission report :44) | **UNPROVEN** — integrity mechanics well tested; adoption/value/cost unmeasured |
| 27 | Invariant + fault-injection suites (test-only) | Pin §3 invariants P1–P6 and publisher-claim model under kills/duplicates/corruption | `308391d` | src +0; test +1190 (`run-invariants.test.mjs`, `run-fault-injection.test.mjs`), spec +56 | The row **is** the evidence: Inv1 200 seeded interleavings; Inv2 140 seeds; Inv4 150 seeds; Inv3 32 seeds; Inv5 64 seeds; Inv6 32 duplicate sequences; F1a/b/c kill-between-receipt-and-publish; F2 duplicate/reorder; F3a/b stale-claim; M1 exhaustive depth-18 model (57 states, no double-post); F4a/b corrupt state `E_STATE` untouched; F5 concurrent accept+supervisor exactly one | **Measured (reliability counts):** seed totals above are exact numbers in the committed tests; this session's full suite (743 pass, §(d)) re-exercised them green on Windows | **FLAG-OFF-CANDIDATE** — not runtime code at all (zero `src/` lines, never loaded by hub/bridge/CLI); measured reliability value is real but it gates other features rather than running by default |
| 28 | Structured-result extraction fix | `parseResult` finds the qualifying JSON object after a prose preamble (balanced-brace scan) | `4af8dd8` | src +61/−6 (`delegation.mjs` only; pre-existing file) | `test/delegation.test.mjs` structured-extraction T1, T1b (fenced), T2 trailing prose, T3 braces/quotes in strings, T4 last-qualifying-wins, T4b earlier-qualifying fallback, T5 malformed stays unstructured, preserved shapes, T6 secret redaction/bounds — 9 named tests in the file's 37 | UNPROVEN — origin is a demo artifact (`docs/reports/mission-persistent-agents.md:130-136`: both demo workers prefaced JSON, extraction returned unstructured); no before/after rate (structured% on real turns) was recorded anywhere | **UNPROVEN** — regression tests exist and pass in the full suite, but extraction success was never counted on a corpus |

**Verdict counts: KEEP-DEFAULT 4 · FLAG-OFF-CANDIDATE 4 · UNPROVEN 20 · DELETE-CANDIDATE 0 (28 rows).**

DELETE audit result (why 0): every feature row has at least one production-reachable caller or an
explicit CLI/library entry point (§(b) traces), so none is wholly dead at feature level. Nearest
candidates examined and **not** deleted at feature level: chat/voice adapters (row 17 — unreachable
without injected transports, but library-reachable and tested; defect is missing wiring, not dead code);
self-edit evaluate (row 15 — unreachable via MCP, reachable in-process); a2a negotiation execution
(row 25 — library-only per mission report). Sub-feature delete-candidates that *do* qualify as
files/exports: the stale `102cf07` perf artifacts (`evals/perf/baseline-102cf07.*`,
`compare-102cf07.*`, `leaderboard.md` still generated from `compare-102cf07` with its FAIL row);
internally-used-only exports with no caller outside their defining file even in tests (probe this
session, examples: `missionIdempotencyKey`/`missionRetryKey` in mission-supervisor.mjs,
`buildTelemetryEvent` in telemetry.mjs:185, `categoryOf` in trace.mjs) — micro-dead exports, not features.

---

## (a) Keep-four re-verification

Targeted suites run **this session** (2026-12-10, this worktree, Windows):
`node --test --import ./test/setup-env.mjs test/mission-supervisor.test.mjs test/decision-gate.test.mjs test/send-reservation.test.mjs test/event-driven-wake.test.mjs`
→ **30 tests, 30 pass, 0 fail, 0 skipped** (duration 10888 ms): mission-supervisor 6/6,
decision-gate 8/8, send-reservation 6/6, event-driven-wake 10/10. Names are listed in rows 1,2,3,5.

Before/after numbers from committed artifacts (`evals/perf/baseline-8ce52a4.*` vs
`compare-3dd64b4.*`, plus the fresh re-measurement this session at HEAD):

| Metric (artifact section) | 8ce52a4 baseline | 3dd64b4 (`compare-3dd64b4.md`) | 5026656 fresh (`compare-5026656.md`) | Keep-four relevance / honesty note |
|---|---|---|---|---|
| Hub startup to ready | 2424.83 ms | 2326.03 ms (−4.07%) PASS | 2397.90 ms (−1.11%) PASS | Default-path cost of the whole branch incl. keep-four wiring; mission code is dynamically imported (cli.mjs:131,148), so hub boot stays clean |
| Bridge startup | 729.87 ms | 707.05 ms (−3.13%) PASS | 678.51 ms (−7.04%) PASS | delegation-mcp is the bridge that loads run-connector **only if** `persistentRuns===true` (delegation-bridge.mjs:407-411); baseline fixture config determines how much of this delta is attributable — not isolated per feature |
| Supervisor tick idle/busy | 3.77 / 6.29 ms | 3.81 / 6.37 ms PASS | 3.81 / 6.38 ms PASS | **Measures `superviseTasksOnce` (hub task supervisor, baseline.mjs:515), not the mission supervisor.** Cited only as "branch did not regress the existing tick gate" |
| Terminal observeRuntime / full status | 2.62 / 421.23 ms | 2.53 / 422.35 ms PASS | 2.53 / 422.61 ms PASS | Full status is git-diff dominated (421 ms); neither row isolates store tx cost (§(c)) |
| Confirmed replay fast/locked | 0.26 / 2.45 ms | 0.27 / 2.59 ms PASS | 0.25 / 2.36 ms PASS | Publisher-path regression check, PASS both times |
| Hub CPU idle / load | 8.80% / 62.32% | 9.54% / 66.29% PASS | 6.20% / 66.15% PASS | Idle CPU flips sign between runs at similar code (cf. `compare-102cf07` FAIL at 13.25%): treat as noisy, near-zero idle **not** proven |
| Tokens per eval case | N/D | N/D SKIP | N/D SKIP | Fake model reports no usage in every artifact; `sin dato` honesty kept |

Fresh artifacts generated this session by the single allowed run `node evals/perf/compare.mjs`
(exit 0, gate PASS 12/FAIL 0/SKIP 1/REPORT 2, script runtime 126120.65 ms for the baseline spawn):
`evals/perf/baseline-5026656.json`, `evals/perf/baseline-5026656.md`,
`evals/perf/compare-5026656.json`, `evals/perf/compare-5026656.md` (all untracked, listed in git status).
Thresholds were not tuned (compare.mjs defaults: >25% median + >10 ms/>100 ms floors).

Keep-four gaps — each metric with **no** before/after measurement, marked UNPROVEN, with the exact
script/command that would measure it:

- **Mission supervisor pass latency/cost: UNPROVEN.** No harness times `superviseMissionPass`
  (mission-supervisor.mjs:1030). Would measure: add a `missionSupervisor` section to
  `evals/perf/baseline.mjs` mirroring `measureSupervisor` (baseline.mjs:513) but calling
  `superviseMissionPass` on the temp-fixture mission from `test/mission-supervisor.test.mjs`
  (idle = checkpoint waiting-decision, busy = receipt-ready), then run
  `node evals/perf/baseline.mjs --sections=missionSupervisor` at HEAD and at `36ab8a7` (base `8ce52a4`
  has no mission supervisor to time — the honest "before" is the manual loop, so report absolute
  pass cost + passes-to-complete, not a ratio).
- **Decision-gate latency (`acceptDecision` tx cost vs store size): UNPROVEN.** Would measure: new
  baseline section timing identical-replay accepts (read-only tx path, still a whole-file parse per
  §(c)) at 10/100/500-event stores — same shapes as `evals/perf/sync-transport.mjs` — via
  `node evals/perf/baseline.mjs --sections=decisionGate` once added; today no such section exists
  and `compare.mjs` explicitly does not ingest sync-transport sections
  (`sync-transport-3dd64b4.md:70`).
- **Send-turn reservation added latency on `silka_delegation_send`: UNPROVEN.** Would measure with
  the same harness as above timing `reserveSendTurn` (persistent-runs.mjs:1173) replay vs fresh
  reserve at the three store shapes; reliability before/after *is* numbered (MISSION §9 arm B:
  turns 2–3 published 0 → row 3 T1 exactly-once), latency is not.
- **Wake latency in ms (mutation → pass start) and idle passes/hour in a running watcher: UNPROVEN
  as an artifact.** Code cadences are exact (1500 ms poll at base → 25 ms debounce + 30 s fallback,
  row 5) and T1/T2/T6 assert counts, but no committed artifact reports a median. Would measure:
  extend the T6 cross-process harness (`test/event-driven-wake.test.mjs`, child mutating a temp
  `runs.json`) to timestamp mutation→pass-start over ≥30 trials and print median/p95, run via
  `node --test --import ./test/setup-env.mjs test/event-driven-wake.test.mjs`; idle cost via
  `node evals/perf/baseline.mjs --sections=resources` with a `watch-runs` process in the idle window.
- **Tokens for any keep-four path: UNPROVEN (N/D).** Every artifact reports `sin dato` for the fake
  smoke model; measuring needs a real-model eval run (`npm run evals` with a usage-reporting model),
  which this package did not run (evidence-only, no spend).

## (b) Flag-off audit

Boot-path trace (file:line, verified this session). `src/silka/cli.mjs` has **zero static imports**
(cli.mjs:1-3 comment + full read): every command is a dynamic `await import()` inside its branch.

- `silka hub` → cli.mjs:79-82 → `hub.mjs` only. hub.mjs:1-15 imports agent-rack client, dispatch,
  merge supervisor, task supervisor, lock, proc, hub-link/owner, paths. **No new run module is loaded
  at hub boot** (no telemetry/persistent-runs/connectors/sync/rack imports in hub.mjs).
- `silka bridge` → cli.mjs:172-175 → `bridge.mjs`. bridge.mjs:1-25 imports MCP SDK, hub, commands,
  state, codemode, containment. **No run-connector/persistent-runs/telemetry loaded.**
- `silka delegation-mcp` (the bridge that can own runs) → cli.mjs:89-92 → `delegation-bridge.mjs`.
  Statically loads two new modules even in minimal config: `safety-policy.mjs` (delegation-bridge.mjs:20)
  and `budget.mjs` via `delegation.mjs:9` (`tokensReportedOf`); `routing.mjs` (delegation-bridge.mjs:15,
  pre-existing file, extended by row 19). The whole run bundle loads **only if**
  `settings.persistentRuns === true`: delegation-bridge.mjs:407-411 dynamically imports
  `run-connector.mjs`, whose static imports (run-connector.mjs:1-11) pull in persistent-runs, run-sync,
  run-sync-server, run-snapshots, a2a-protocol, telemetry, run-followup in one graph.
- Watch loops are explicit CLI commands only: `watch-runs` cli.mjs:114, `watch-mission` cli.mjs:131,
  `watch-missions` cli.mjs:148; `rack` cli.mjs:420; `runs sync …` cli.mjs:429 (run-sync then
  dynamically imports server/loop per command, run-sync.mjs:480,547,632); `template` cli.mjs:391.

Per non-keep feature (loaded on default CLI/hub startup? · allocate at boot? · write `runs.json`/any
file at boot or idle? · existing env/flag gate?):

| Feature | Loaded at hub/bridge boot? | Allocates at boot? | Writes at boot/idle? | Existing gate |
|---|---|---|---|---|
| Telemetry (6) | Module graph only inside run-connector bundle (persistentRuns on); hub/bridge: no | Emitter resolved per store/pass; default = shared no-op (telemetry.mjs:242-243) | Writes **only** if a JSONL sink is configured: `settings.telemetryFile` (run-connector.mjs:52-54) or `--telemetry` CLI opts; otherwise zero I/O | `settings.telemetryFile` / `--telemetry <file>` (opt-in, default off) |
| Trace viewer (7) | No (rack-view/dashboard/evals CLI only) | No | Writes output HTML only when invoked | Explicit CLI/script invocation only |
| Swarm variants (8) | Store methods exist in persistent-runs module (loaded when persistentRuns on); supervisor variant pass only in watch-mission process | No boot allocation; rows created on spawn | `runs.json` only on spawn/select/exhaust txs | Per-checkpoint `variants` opt-in in supervisor profile (mission-supervisor.mjs:115-153); depth gate hides tools (test T5) |
| Shared memory (9) | Via persistent-runs module + run-connector tools when persistentRuns on | Index tables lazily added inside tx (persistent-runs.mjs:315-318) | No boot/idle write; fact appends are explicit tool calls (also appends workspace memory file inside tx, :2896-2926) | Master `persistentRuns` only; no per-feature switch |
| Evals gate (10) / judge (11) | No (`evals/` scripts, CI workflows) | No | Artifacts only when run | Explicit invocation; judge `--judge` opt-in, default simulated |
| Scheduler (12) | No at hub/bridge; `mission-scheduler.mjs` only via `watch-missions` (cli.mjs:148) or library | One wake gate + fallback timer only inside watch loop | Idle: fallback passes only; scheduler state written on ticks when changed (persistent-runs.mjs:1810-1812 changed-only) | Explicit command; per-run priority/wake config validated at open |
| Multiplayer (13) | Store tables in persistent-runs module when persistentRuns on | Presence map is in `runs.json`, no in-memory boot state | Writes only on heartbeat/grant/takeover calls; expiry pruned lazily inside later txs (:1815-1822) — a read-adjacent tx can write an expiry flip | Master `persistentRuns`; legacy mode = no grants ⇒ today's behavior (:61-65) |
| Snapshots (14) | `run-snapshots.mjs` statically imported by run-connector.mjs:8 + persistent-runs.mjs:12 when bundle loads | Canonical-projection helpers only | Snapshot/replay reads write nothing; fork writes one tx on explicit call | Master `persistentRuns` only |
| Self-edit (15) | `self-edit.mjs` imported by persistent-runs.mjs:24 when bundle loads | Tables added lazily in tx (:327-334) | No boot/idle write; writes on propose/evaluate/apply/rollback calls. **Evaluate unreachable via MCP** (no runner injected, run-connector.mjs:82-85) | Master `persistentRuns`; policy allowlist refuses eval/gate targets |
| Connectors core + chat/voice (16,17) | `connectors.mjs` imported by supervisor/scheduler/run-followup — none at hub boot; run-followup loads only in watch processes | Registry built per pass/target (`connectorRegistryForTarget`, connectors.mjs:1045); github default returns `undefined` registry (:1071) | Delivery claim files written **at publish time only** (per-connector delivery dirs); nothing at boot/idle | Target `connector` id in profile; tokens env-only at publish: `SILKA_WEBHOOK_TOKEN` (:311), `SILKA_CHAT_TOKEN` (:761), `SILKA_VOICE_TOKEN` (:902); chat/voice transports must be injected (`opts.chat/voice`) |
| Safety approvals (18) | **Yes, partially:** safety-policy statically loaded by delegation-bridge.mjs:20 even with persistentRuns off | Assertion factory per project call (delegation-bridge.mjs:310-320,372); no boot state, no timers | No boot write; approval rows written on request/decide/consume txs. Consume is called immediately before dispatch | Profile `settings.safety.acceptUnsandboxedAgentWorkspaceWriteRisk` (delegation-bridge.mjs:306) selects posture; approvals themselves are per-action, no standing switch |
| Budgets/routing/cache (19) | `budget.mjs` statically loaded via delegation.mjs:9 at delegation-mcp boot; store budget code when persistentRuns on | `normalizeBudget(defaultBudget)` validated once in store constructor (persistent-runs.mjs:277) | No boot write; pause marking is a journal tx at exhaustion (:1530s region, budgetState :1513); cache rows on explicit store calls | `settings.defaultBudget` (run-connector.mjs:60) or per-run budget; absent budget = unbounded derivation, all-null token usage never pauses (test T2) |
| Rack view (20) / dashboard (21) | No (cli.mjs:420 dynamic import only for `silka rack`) | Dashboard server only for `rack serve` (loopback bind, explicit command) | Snapshot reads write nothing; halt/resume are explicit txs; dashboard writes only the `--html` file when asked | Explicit command; serve refuses non-loopback (test T3) |
| Sync core + transport (22,23) | `run-sync.mjs`/`run-sync-server.mjs` statically in run-connector graph when persistentRuns on; server listen only via `runs sync serve` | No listener/timer at boot; node identity validated at connector construction (run-connector.mjs:39-42) | No boot/idle write; import/failover write on explicit fetch/import/failover calls | `SILKA_SYNC_TOKEN` required, refused when unset (run-sync.mjs:398-400); `SILKA_SYNC_TLS_CA` env for https fetch (run-connector.mjs:23); plaintext loopback-only; writer gate only when `settings.nodeId` set, unset = legacy no-gate (persistent-runs.mjs:269-273) |
| Autosync loop (24) | No (run-sync.mjs:632 dynamic import inside `runs sync watch` only) | **When started:** fs.watch on store dir + fallback timer + backoff gate (run-sync-loop.mjs) — the only new feature that allocates watchers on start, by design | Idle-started loop writes nothing (test T2 idle silence); pushes/imports on wake/fallback ticks | Explicit `silka runs sync watch` command; refuses without `SILKA_SYNC_TOKEN` (test CLI case) |
| A2A (25) | Module in run-connector graph when persistentRuns on (run-connector.mjs:9) | Mailbox/channel built in createRunTools; no timers/listeners | Writes only on send/accept/result calls (journal events) | Master `persistentRuns` only; MCP extras pattern (pinned v2 contract untouched) |
| Templates/signing (26) | No (cli.mjs:391 dynamic) | No | Writes only into operator-chosen registry/target dirs on publish/install | Explicit command; signing key/ring are explicit args; `--require-signature` opt-in |
| Invariants (27) / extraction fix (28) | Tests: never in src graph. Fix: `delegation.mjs` is on the delegation path (pre-existing) | n/a | n/a | n/a |

Headline findings for flag design: (1) hub and plain bridge boot paths are already clean — the entire
bundle hangs off one existing master gate, `settings.persistentRuns === true`
(delegation-bridge.mjs:407), plus two static loads (`safety-policy`, `budget`-via-delegation) that
allocate nothing and write nothing at boot. (2) Inside that gate there is **no per-feature switch**:
creating run tools statically imports sync server, a2a, snapshots and registers every extra tool
(memory, self-edit, sync fetch, a2a, budgets, scheduler seeding) unconditionally
(run-connector.mjs:5-11,36-54). (3) The only idle-capable allocators (watch loops, autosync) are
already explicit-command-only. So a minimal flag package does not need new boot-path surgery; it needs
registration-level switches inside `createRunTools` and dynamic imports behind them.

**Minimal flag design proposal (proposal only — no implementation in this package).** All flags default
**off** (= feature unexposed), read once in the bridge process, master-gated by the existing
`settings.persistentRuns === true`:

| Proposed flag | Default | Gates | Load guarantee (off) | Allocate guarantee (off) | Write guarantee (off) |
|---|---|---|---|---|---|
| `SILKA_RUN_SYNC=1` | off | `silka_run_sync_*` tools + `settings.nodeId` writer gate | `run-sync.mjs`/`run-sync-server.mjs` not imported (dynamic import inside the gated builder) | No server, no fetch client, `SILKA_SYNC_TOKEN`/`SILKA_SYNC_TLS_CA` never read | No import/failover/push tx reachable via MCP |
| `SILKA_RUN_AUTOSYNC=1` | off | `runs sync watch` loop only | `run-sync-loop.mjs` not imported | No fs.watch, no fallback/backoff timers | Loop cannot write; divergence surface unreachable |
| `SILKA_RUN_A2A=1` | off | `silka_a2a_send`/`silka_a2a_inbox` extras | `a2a-protocol.mjs` not imported | No mailbox/channel built | No a2a journal events via MCP |
| `SILKA_RUN_MEMORY=1` | off | memory write/search/summarize/state tools | Store memory methods remain in-module (split only if a later package extracts them; flag gates exposure) | No memory workspace resolution wired | No fact appends/supersessions via MCP |
| `SILKA_RUN_SELFEDIT=1` | off | self-edit propose/list/apply/rollback tools | `self-edit.mjs` target validation not wired into connector | No `runSelfEvals` slot wired (already uninjected) | No proposal/apply/rollback tx via MCP |
| `SILKA_RUN_SNAPSHOTS=1` | off | snapshot/fork/replay/diff tools | `run-snapshots.mjs` not imported by connector (store keeps its internal canonical-projection use for sync hashing — stated exception) | No replay/diff builders wired | Fork (the only writing op) unreachable via MCP |
| `SILKA_RUN_SCHEDULER=1` | off | scheduler-config seeding props on open + scheduler tools | `mission-scheduler-config.mjs` validation not wired into connector | No scheduler state seeding | `setSchedulerConfig`/`updateSchedulerState` unreachable via MCP (watch-missions CLI remains library-gated) |
| `SILKA_RUN_SAFETY=off` semantics inverted deliberately: existing profile posture stays; propose `SILKA_SAFETY_ASSERTIONS=0` to bypass assertion calls | **on** (safety is not default-off; brief's default-off applies to bundle extras) | `createSafetyAssertion` wiring in delegation-bridge | `safety-policy.mjs` still statically imported (documented residual; removing it needs the later monolith split) | No per-project assertion factory calls | No approval request/consume tx; policy decisions fall back to profile posture only |

Sizing note: flags 1–7 are one `createRunTools` builder split (core tools vs extras builders) plus
converting run-connector.mjs:6-9 static imports to the gated dynamic imports — no store change, no
`runs.json` shape change. Keep-four behavior (supervisor pass path, acceptDecision, reserveSendTurn,
wake gate) must be byte-identical with all flags off; that is the acceptance test for the follow-up package.

## (c) `runs.json` cost audit

**Write/read architecture (verified by grep this session).** The store is one JSON document
(`persistent-runs.mjs:284` `path.join(directory,'runs.json')`, db `{version,runs,events,attempts,
operations,followups,setups,variants,memory,presence,grants,selfEdits,selfEditConfig,approvals,
semanticCache}` initialized lazily inside tx, :297-342). Exactly **one** whole-file rewrite site
serves it: `tx()` (persistent-runs.mjs:289-355) takes `withFileLock(file+'.lock')`, **reads and
`JSON.parse`s the entire file on every call** (:294), runs the mutation, and iff `changed:true` calls
`writeDurableJson(file, db)` (:345) — tmp file `wx 0o600` + write + fsync + atomic rename
(lock.mjs:232-240, no directory fsync). Counts this session: **73 `tx((db)=>…)` call sites**,
**33 `changed: true` sites** in persistent-runs.mjs. The only other `writeDurableJson` callers write
different files (rack-launch-receipts.mjs:31 claim file; project-completion.mjs:64 delivery state) —
they are not `runs.json` rewrites. Every store method (~55 public methods) funnels through tx, so
cost per operation = O(file size) parse + (on change) O(file size) stringify+fsync+rename, under one
file lock — lock hold time grows with journal size, serializing all actors below.

**Actors sharing the one file** (all through the same tx/lock): supervisor passes and scheduler ticks
(`updateSchedulerState` changed-only write, :1810-1812; config seeding), telemetry-adjacent paths
(note: telemetry itself writes a separate JSONL sink, never `runs.json` — telemetry.mjs:276-287;
the store only *reads* the emitter), sync import/failover (`importSyncPacket` one big tx :2372,
`failoverSync` :2696), every run-connector MCP tool (send/acceptDecision/reserve variants/memory/
self-edit/approvals/budgets/halt), presence heartbeats and lazy expiry pruning inside unrelated txs
(approvals expiry flip :506-538 persists via the same changed-write mechanism — reads can write),
snapshot forks (copy-under-tx :2175), and run-memory index rows written in the same tx as the
workspace memory append (:2896-2926, with the documented cross-store crash window :363-371).

**Quantified cost from perf artifacts (no dedicated `runs.json` rewrite benchmark exists — gap stated):**

- Startup/observe rows in compare artifacts are **not** `runs.json` costs and are not claimed as such:
  hub startup 2424.83→2397.90 ms and bridge 729.87→678.51 ms (store not opened at hub boot, §(b));
  full terminal status 421.23→422.61 ms is dominated by git `taskChanges` subprocesses
  (baseline-8ce52a4.md:18 method line), observeRuntime 2.62→2.53 ms bypasses the store.
- The only scaling numbers that include whole-store writes are the sync-transport import arms
  (`evals/perf/sync-transport-3dd64b4.md`, n=30 medians, fresh-store import + export roundtrip):
  ~10 events: file arm 13.3 ms (packet 7,220 B); ~100 events: 35.12 ms (66,424 B);
  ~500 events: 71.02 ms (329,849 B) — i.e. import/write cost grows roughly with journal bytes and
  the 500-event packet already costs ~71 ms median / 122.98 ms p95 for one tx. Wire arms are
  13.37 / 24.58 / 60.88 ms (loopback in-process; artifact caveat applies).
- Tracked repo size (REPORT, not gated): 3.46 MiB → 5.34 MiB (+54.2%) at `5026656`
  (compare-5026656.md:30) — code/docs growth, not runtime store growth.
- Conclusion: cost today is *correctness-bounded, not benchmark-bounded*: whole-file tx is safe and
  simple, and the artifacts prove no regression at smoke scale, but nothing measures tx latency at
  10k+ events, lock hold time under concurrent supervisor+scheduler+bridge contention, or fsync cost
  on the target disk. §(a) names the harness that would.

**Append-only log + compaction design sketch (proposal text only, no implementation).**
Boundary: replace the inside of `tx()` behind the existing store-method surface — methods keep
returning `{value, changed}`; a new `RunLog` interface owns persistence:
`append(records[]) -> seq` (one lock-domain commit batch), `readFrom(seq)` for prefix reads,
`snapshot() -> {seq, tables}` for compaction, `recover() -> tables+tailSeq`.
Record shape: one JSON line per committed mutation batch:
`{seq, txId, at, ops:[{table,key,beforeHash?,after:row|null}], claims:[operationKeys…]}` reusing the
current table names and row shapes verbatim (no stored-value change; A4-compatible), so existing
validation/hash code (`canonicalProjection`, operations-table claims) ports unchanged.
Compaction: when log bytes exceed `max(2× snapshot bytes, 8 MiB)` (tunable constant, proposal),
write snapshot to tmp + fsync + rename + fsync-dir, then truncate/replace log under the same file
lock with a `baseSeq` header; readers older than baseSeq fail closed `E_STATE` (never silent reset,
preserving F4 behavior). Crash semantics: append = single `writeSync`+`fsync` of the whole batch
line before ack; recovery scans to the last complete newline-terminated, checksum-valid record and
truncates a torn tail (torn = incomplete/no trailing newline/bad checksum) **without** applying it —
mirroring today's "crash between consume and dispatch loses the approval fail-closed" rule
(persistent-runs.mjs:3804-3806). Lazy-expiry flips (approvals/presence) become explicit appended
`expire` ops emitted by whichever tx first observes them, preserving exactly-once transition events.
What the later tests must prove (named here so the follow-up package cannot skip them):
(1) **Property test:** random operation sequences (send/observe/accept/reserve/vote/expire/fork)
run against both whole-file and log stores yield identical observable states, claim outcomes, and
hashes (model-based, seeded, incl. compaction at random points); (2) **kill-at-random-point fault
injection:** SIGKILL the writer at random append/compaction points ×N seeds — recovery always lands
on a prefix-consistent state, no partial record applied, exactly-one claims (decision/variant/
approval-consume) hold, corrupt mid-log (not just tail) fails closed `E_STATE` with file untouched;
(3) **benchmark gate:** tx latency at 10/100/500/5000-event stores vs today's whole-file numbers
above, committed via evals/perf before merge.

## (d) Suite-at-base result

Full `npm test` (`node --test --import ./test/setup-env.mjs "test/*.test.mjs"`) run **this session**
at clean HEAD `5026656` in this worktree (Windows), before any report edits, no code edited to fix
anything (nothing failed):

- **744 tests · 743 pass · 1 skipped · 0 fail · 0 cancelled** (duration 168959.6562 ms, exit 0).
- The single skip, verbatim: `cleanup removes a dangling POSIX symlink but leaves a material directory intact`
  (POSIX-only case, skipped on win32 — marked `# SKIP` in output).
- No failing tests to name. One deprecation warning printed by Node (`DEP0190` child-process shell
  args, from a test-spawned child) — informational only, recorded here because it appears in output.
- Targeted keep-four suites (same session, §(a)): 30/30 pass. Compare gate re-run (§(a)): PASS 12/0/1/2.

This matches the closing report's count at `ab9b7f0` (744 tests, 743 pass, 1 skipped,
`docs/reports/mission-persistent-agents.md:9-11`) — the two intervening commits (`653f01c`, `ab9b7f0`)
added/changed tests without changing the total at this host.

## Summary

- Verdicts: **KEEP-DEFAULT 4** (supervisor, decision gate, turn reservation, event-driven wake —
  each with its UNPROVEN sub-metrics named in §(a)) · **FLAG-OFF-CANDIDATE 4** (evals perf gate,
  sync core, sync transport, invariant suites) · **UNPROVEN 20** · **DELETE-CANDIDATE 0** at feature
  level (stale `102cf07` artifacts and micro-dead exports named in the table as file-level candidates).
- Keep-four measurement gaps: mission pass latency, decision/reserve tx latency, wake-latency ms,
  and all token figures have no before/after artifact — exact measuring scripts named in §(a).
- Flag audit headliners: hub/plain-bridge boot loads none of the new bundle; everything hangs off
  `settings.persistentRuns === true` (delegation-bridge.mjs:407) except static `safety-policy`/`budget`
  loads that allocate/write nothing at boot; inside the gate there is no per-feature switch — §(b)
  proposes seven default-off env flags (sync, autosync, a2a, memory, self-edit, snapshots, scheduler)
  with load/allocate/write guarantees, proposal only.
- `runs.json`: one whole-file rewrite/read site behind 73 tx call sites shared by all run actors;
  measured scaling only via sync import arms (71.02 ms @500 events); append-only + compaction sketch
  and its property/fault-injection obligations in §(c).
- Suites: full 744 tests / 743 pass / 1 skip / 0 fail; targeted keep-four 30/30.
- Files changed by this package (all uncommitted): `docs/reports/triage-branch-a.md` (this report),
  plus compare artifacts `evals/perf/baseline-5026656.{json,md}` and
  `evals/perf/compare-5026656.{json,md}` from the single allowed `compare.mjs` run. No JS touched.

---

## (e) TRIAGE-A2-FLAGS implementation (2026-12-10, branch triage/a-evidence @c3baa07, uncommitted)

Implements the §(b) seven-flag proposal. All seven flags default **off**, are read once per
construction/command from the owning process env (`src/silka/feature-flags.mjs:11-50`;
enabled iff `1` or case-insensitive `true`), and sit inside the unchanged master gate
`settings.persistentRuns === true` (`delegation-bridge.mjs:407`, re-verified). Re-verified
standing facts: `cli.mjs` still has **0 static imports** (flags module is dynamically
imported only inside the gated branches); hub and plain-bridge boot paths are untouched
(`git diff` for `cli.mjs` shows only the two gate insertions). The keep four (supervisor,
decision gate, turn reservation, event-driven wake) are **not** flagged: they stay listed,
bound, and green at default env (30/30, below). `persistent-runs.mjs` was not split and the
storage layer was not touched, per scope.

Tests were written first (`test/feature-flags.test.mjs`, 15 tests): run against base
`c3baa07` before implementation, the off/trace/CLI assertions failed as expected (gated
tools exposed, sync/a2a modules loaded at construction, no flag refusal on CLI sync/watch/
watch-missions) while the on-path assertions passed (the behavior pre-existed). After
implementation all 15 pass.

### Per-flag mechanism, off proof, on proof

| Flag | Gate mechanism (file:line) | Off guarantees proven (test) | On proof |
|---|---|---|---|
| `SILKA_RUN_SYNC=1` | Connector: features snapshot `run-connector.mjs:70`; `settings.nodeId` read/validated only when on `:75`; sync tool schemas conditional spread `:347`; actions bound only when on `:510`; `run-sync.mjs`/`run-sync-server.mjs` dynamic-imported on first action use `:86-87`. CLI: `cli.mjs:438` refuses before importing `run-sync.mjs`; library handler repeats the gate `run-sync.mjs:471`. | `flags off: connector exposes no gated tools/actions…` (export/import/failover/fetch/writer_state unlisted+unbound); `sync off: settings.nodeId is not validated…` (valid id opens no writer gate, invalid id tolerated, no `writerNodeId` on record); `trace: connector construction…` (no `run-sync.mjs`/`run-sync-server.mjs` in load trace); `trace+cli: silka runs sync export with sync off…` (exit 1 naming `SILKA_RUN_SYNC`, no packet file, trace lacks all three sync modules). `SILKA_SYNC_TOKEN`/`SILKA_SYNC_TLS_CA` are read only inside the gated fetch action. | `sync on: …export produces a packet…` (invalid nodeId throws `E_INPUT`, packet `kind`/`nodeId`/`events`, `writer_state`); schema pattern drift-guarded vs `NODE_ID_PATTERN`; existing suites `run-sync`/`-network`/`-tls` MCP extras + CLI serve/pull (41-test sync batch green). |
| `SILKA_RUN_AUTOSYNC=1` | CLI: `cli.mjs:439` (in addition to sync) before any sync import; handler: `run-sync.mjs:635` before token read and before the `run-sync-loop.mjs` dynamic import; constructor: `run-sync-loop.mjs:313` (no loop object ⇒ no fs.watch, no fallback/backoff timers). | `autosync off: runSyncCommand watch refuses on the flag before token/print…` (rejects `SILKA_RUN_AUTOSYNC`, prints nothing, runs.json untouched path); `trace+cli: silka runs sync watch with autosync off…` (trace lacks `run-sync-loop.mjs`/`run-sync-server.mjs`/`run-sync.mjs`). | Same flags test, second half: with both flags on the refusal becomes the pre-existing `SILKA_SYNC_TOKEN` gate (flag gate passed); existing autosync suites (loop convergence, CLI watch converge/abort, HTTPS watch) green in the 41-test batch. |
| `SILKA_RUN_A2A=1` | Connector: schemas conditional spread `run-connector.mjs:382`; actions `:559`; `a2a-protocol.mjs` dynamic-imported on first send/inbox `:86-89` (no mailbox/channel built while off). | Off test 1 (send/inbox unlisted+unbound); `flags off: exercising open/send…` (inbox contains no `silka-a2a` journal events); trace lacks `a2a-protocol.mjs` while off, and (lazy control) also at construction while on. | `a2a on: send/inbox work through the actions…` (discover envelope lands once, inbox replays it; kind enum drift-guarded vs `A2A_KINDS`); `a2a-protocol` suite T7 MCP extras green (per-test opt-in). |
| `SILKA_RUN_MEMORY=1` | Connector: contract filter `:304`; actions `:435`; workspace resolver wired only when on `:129`; watcher memory deps wired only when on `mission-supervisor.mjs:1112`, `mission-scheduler.mjs:686`. | Off test 1 (4 memory tools unlisted+unbound); `flags off: exercising open/send…` (no `.silka` workspace file, no memory index rows for the run); supervisor/event-wake suites green at default env with no memory field. | `memory on: write/search/state…` (fact counted in state, workspace `decisions.jsonl` written only then); `run-memory` suite (8) green incl. T7 MCP (per-test opt-in). |
| `SILKA_RUN_SELFEDIT=1` | Connector: contract filter `:304`; actions `:472`; workspace resolver wired only when on `:135`. | Off test 1 (4 self-edit tools unlisted+unbound); `flags off: exercising open/send…` (no self-edit rows for the run). | `self-edit on: propose/list…` (proposal `proposed`, list returns it); `self-edit` suite (10, library-direct) unchanged and green — it never used the connector. |
| `SILKA_RUN_SNAPSHOTS=1` | Connector: contract filter `:304`; actions `:584`; connector-side `run-snapshots.mjs` (replay/diff) imported on first use `:86-89`. | Off test 1 (snapshot/fork/replay/diff unlisted+unbound); `flags off: exercising open/send…` (run count +1 only — no fork written). | `snapshots on: snapshot/fork/replay/diff…` (fork provenance, replay hash equality, diff ids/hashes); `run-snapshots` suite (7) green incl. T7 MCP (per-test opt-in). |
| `SILKA_RUN_SCHEDULER=1` | Connector: write-tool filter `:304`; `silka_run_open` priority/wake props only when on `:316` and stripped in the action wrapper `:402`; set/update actions `:447`. CLI: `cli.mjs:151` refuses before importing `mission-scheduler.mjs`. Library: `watchMissions` refuses at `mission-scheduler.mjs:617` before any read/mkdir/gate. | Off test 1 (set/update unlisted+unbound; `list_scheduler_runs` retained — deviation 3); `flags off: exercising open/send…` (priority/wake passed straight to the action still seed nothing: no `schedulerConfig`/`schedulerState`); `trace+cli: silka project watch-missions with scheduler off…` (exit 1 naming `SILKA_RUN_SCHEDULER`, trace lacks `mission-scheduler.mjs`). | `scheduler on: open seeds priority, set/list…` (priority 7 seeded, set to 9, list shows 9); `mission-scheduler` suite (13) green incl. `watchMissions` tick (per-suite opt-in). |

### Deviations from the §(b) proposal (each forced by code, with evidence)

1. **Sync CLI verbs are gated too** (`cli.mjs:438`, `run-sync.mjs:471`), beyond the proposal's
   MCP-tools scope: the CLI verbs drive the same bridge sync tools (serve/pull adapters and
   file verbs call `silka_run_sync_*`, `run-sync.mjs:506-522,590-607`) and would otherwise
   load `run-sync.mjs`/`run-sync-server.mjs` while off, breaking the no-load goal.
2. **Autosync watch requires both flags** (sync + autosync at `cli.mjs:438-439`,
   `run-sync.mjs:471,635`): the loop's bridge adapter calls the sync tools and the scheduler
   discovery RPC (`run-sync-loop.mjs:278-279`), so autosync-alone cannot work through a
   bridge; the CLI process env propagates to the bridge child (`run-sync.mjs:387-392`).
3. **`silka_run_list_scheduler_runs` stays always exposed** (read-only discovery): rack-view
   throws without it (`rack-view.mjs:540-546`), and autosync discovery depends on it
   (`run-sync-loop.mjs:278`). Only the scheduler *writing* tools, seeding props, and loops
   are gated. It allocates no state and writes nothing (read-only tx,
   `persistent-runs.mjs:1460`).
4. **Scheduler loop gated at CLI pre-import (`cli.mjs:151`) and library entry
   (`mission-scheduler.mjs:617`)**, not only in the connector. The tick-level
   `createMissionScheduler` stays an ungated library API (explicit in-process use).
5. **Watcher memory deps gated by the watcher process env**
   (`mission-supervisor.mjs:1112`, `mission-scheduler.mjs:686`): while `SILKA_RUN_MEMORY`
   is off, `watchMission`/`watchMissions` pass no memory dep, so passes make no failing
   memory RPCs and carry no `result.memory` field — the designed degradation forwarder
   (`mission-supervisor.mjs:932-955`) is preserved for injected deps. The supervisor core
   path is byte-identical either way (keep suites green).
6. **Lazy-load seam is first-action-use dynamic import, not an async builder**
   (`run-connector.mjs:86-89`): `createRunTools` is a synchronous API (bridge caller +
   8 test callers); converting it to async would break sync callers. The trace control
   test proves the stronger property anyway: even with flags on, construction loads
   neither `run-sync.mjs` nor `a2a-protocol.mjs` — they load on first action use.
7. **Schema constants mirrored locally** (`SYNC_NODE_ID_PATTERN`, `SYNC_TLS_CA_ENV`,
   `A2A_KIND_NAMES`, `run-connector.mjs:19-23`) instead of importing the owning modules for
   schemas; drift is test-guarded (sync pattern equality, a2a kind-enum equality in the
   on-tests above).
8. **No safety flag implemented**: the proposal's 8th row was an inverted, on-by-default
   `SILKA_SAFETY_ASSERTIONS=0` bypass, outside this package's seven default-off flags.
   `safety-policy.mjs` still loads statically at delegation-mcp boot
   (`delegation-bridge.mjs:20`) — unchanged residual, as the audit recorded.
9. **Flag values**: `1` or case-insensitive `true` enable; anything else (incl. unset/`0`)
   is off (`feature-flags.mjs:24-28`). The proposal wrote `=1`; accepting `true` is additive.
10. **A2A node identity follows the sync flag**: with sync off but a2a on, the connector
    passes `nodeId: null` to channel/mailbox construction (sync identity is the sync
    feature); previously `settings.nodeId` flowed regardless (`run-connector.mjs:75`).

### Residuals (still loading/present while off, and why)

- **Store helper modules load via `persistent-runs.mjs`** whenever the store loads:
  `run-snapshots.mjs` (canonical projection, `persistent-runs.mjs:12`), `self-edit.mjs`
  (`:20-24`), `memory.mjs` (`:13`), `mission-scheduler-config.mjs` (`:5-7`). The load-trace
  test asserts their presence while off (and asserts the separable modules' absence).
  Removing them needs the persistent-runs split — explicitly a later package. Their cost
  is inside both measurement configs (below), so the off-vs-on delta is unaffected.
- **Store methods for gated features remain library-side** (memory write, self-edit
  propose, fork, scheduler config, sync import/failover inside `persistent-runs.mjs`):
  direct in-process calls are explicit code opt-in; MCP/CLI exposure is gated. The empty
  tables (`memory:{}`, `selfEdits:{}`…) are initialized inside every tx
  (`persistent-runs.mjs:315-334`) — pre-existing store shape, no feature rows (asserted).
- **Supervisor `callFromRuns` routes stay ungated library-side**
  (`mission-supervisor.mjs:173+`): injected-connection tests and the scheduler library
  depend on them; bridge exposure of the same names is gated in the connector.
- **Schema descriptor literals** for sync/a2a tool props are built per `createRunTools`
  call even while off (pure connector-local objects; no module load, I/O, store, cache,
  timer, watcher, mailbox, or server). The proposal's allocate guarantees (no
  server/mailbox/timers, token never read) are unaffected.
- **`safety-policy.mjs` / `budget.mjs`** static loads at delegation-mcp boot (audit §(b),
  deviation 8) — allocate and write nothing at boot; unchanged.

### Startup / RAM measurement (`node evals/perf/flags-startup.mjs`, two full runs)

Method: spawn `silka delegation-mcp` over stdio (temp config/data dirs, temp connector and
agent-rack config, no hub started), time spawn→`tools/list` after `initialize` (the
`bridgeStartup` endpoint of `baseline.mjs`), sample child RSS (win32 `WorkingSet64`) after
`tools/list`; 5 measured reps + 1 discarded warmup per configuration per run. Artifacts:
`evals/perf/flags-startup-triage-a.{json,md}` (run 1) and
`evals/perf/flags-startup-triage-a-run2.{json,md}` (run 2). No thresholds were tuned or
applied (the script only reports).

| Config | Run 1 startup median (spread) | Run 2 startup median (spread) | Run 1 RSS median | Run 2 RSS median | Tools listed |
|---|---|---|---|---|---|
| minimal (control, no persistentRuns) | 760.21 ms (249.04) | 761.76 ms (74.10) | 71.63 MiB | 71.91 MiB | 6 |
| persistent-off (all flags unset) | 804.57 ms (105.21) | 747.41 ms (56.64) | 74.71 MiB | 74.80 MiB | 36 |
| persistent-on (all flags `1`) | 795.92 ms (52.24) | 759.94 ms (35.91) | 75.30 MiB | 75.08 MiB | 57 |

Against the committed baselines: minimal-shape bridge median here (760.21 / 761.76 ms) sits
~+4% over the `baseline-8ce52a4` bridge median **729.87 ms** (same endpoint; this script
speaks NDJSON directly instead of the SDK client, and the machine state is this session's —
read as a same-method control, not a regression claim). Hub startup (**2424.83 ms**
baseline) is an unaffected control: the hub path is untouched by this diff (only gated
branch insertions in `cli.mjs`), so no hub number was re-measured.

Off-vs-on honesty: the startup delta flips sign between runs (−8.65 ms in run 1,
+12.53 ms in run 2) and is smaller than either configuration's spread in both runs — **the
startup delta sits inside run-to-run noise**; turning all seven features on costs no
measurable startup time at this scale. RSS is consistently higher with flags on
(+0.59 MiB run 1, +0.28 MiB run 2) with overlapping spreads (~1 MiB), so the direction is
consistent but the magnitude is inside the spread — reported as suggestive, not conclusive.
The 21-tool exposure difference (36 vs 57) confirms the on-config really wired everything.

### Test opt-ins applied to existing suites (setup-env.mjs untouched, verified by git status)

Per-test (flag set inside the one test, restored after): `a2a-protocol` T7
(`SILKA_RUN_A2A`), `run-memory` T7 (`SILKA_RUN_MEMORY`), `run-snapshots` T7
(`SILKA_RUN_SNAPSHOTS`), `run-sync` CLI-commands and MCP-extras tests (`SILKA_RUN_SYNC`).
Per-suite (file-top env for that test process only): `run-sync-network`,
`run-sync-tls` (`SILKA_RUN_SYNC`); `run-sync-autosync`, `run-sync-autosync-net`
(`SILKA_RUN_SYNC` + `SILKA_RUN_AUTOSYNC`); `mission-scheduler` (`SILKA_RUN_SCHEDULER`).
Verified unaffected, no change: `decision-gate` T7 (keep tools only), `safety-policy` T6
(approvals are not gated), `self-edit` (library-direct, no connector), `rack-view`/
`rack-dashboard` (spawn-free `callFromRuns` + retained discovery tool), `delegation`
(listTools without runTools), `run-tools-contract` (pinned JSON unchanged),
`swarm-variants`/`multiplayer`/`budget` (ungated features), `mission-supervisor`/
`event-driven-wake` (keep-four; memory dep now omitted by default, no `memory` assertions
exist in those files).

### Verification counts (this session, this worktree)

- New flags suite: **15/15 pass** (incl. 5 subprocess load-trace tests).
- Keep-four targeted: **30/30 pass** (mission-supervisor 6, decision-gate 8,
  send-reservation 6, event-driven-wake 10) at default env.
- Per-feature targeted: a2a+memory+snapshots+self-edit+scheduler **46/46**; five sync
  suites **41/41**; safety+rack-view+rack-dashboard+delegation+contract **64/64**.
- Full `npm test`: **759 tests · 758 pass · 1 skipped · 0 fail** (duration 180343 ms).
  The single skip is the same POSIX-symlink case as base §(d); delta vs base (744) is
  exactly the 15 new flags tests. No pre-existing failures to isolate (§(d) base was green
  743/1/0, and the full suite here is green with zero failures).

Files changed (all uncommitted, this worktree only): `src/silka/feature-flags.mjs` (new),
`src/silka/run-connector.mjs`, `src/silka/cli.mjs`, `src/silka/run-sync.mjs`,
`src/silka/run-sync-loop.mjs`, `src/silka/mission-scheduler.mjs`,
`src/silka/mission-supervisor.mjs`; tests `test/feature-flags.test.mjs` (+
`flags-trace-{hooks,register,child}.mjs`, new) and the nine opt-in test files above;
`evals/perf/flags-startup.mjs` (new) + its two run artifacts; this report append.
`test/setup-env.mjs` untouched; no new npm dependencies; no commits.

## (f) TRIAGE-A3-SPLIT-WAVE1 — behavior-preserving leaf extraction (2026-12-10, branch triage/a-evidence @d3d5d00, uncommitted)

Base at this head: `src/silka/persistent-runs.mjs` = **4009 splitlines** (unchanged from
5026656; recount verified in this worktree before any edit). Public exports at base (8):
`variantBaseKey`, `variantIdempotencyKey`, `PRESENCE_TTL_MS`, `RUN_ROLES`,
`DEFAULT_APPROVAL_TTL_MS`, `APPROVAL_KINDS`, `RUN_MEMORY_SUMMARY_MAX_BYTES`,
`createPersistentRuns`. Real external importers in `src/` (import statements only, rest are
comments/string literals): `run-connector.mjs` (`createPersistentRuns`),
`a2a-protocol.mjs` (`PRESENCE_TTL_MS`, `RUN_ROLES`), `mission-supervisor.mjs`
(`variantIdempotencyKey`), `rack-view.mjs` (`PRESENCE_TTL_MS`). 27 test files import
`createPersistentRuns` (all via the factory; `a2a-protocol.test.mjs` also `PRESENCE_TTL_MS`).

### Part 1 — domain map (line ranges at d3d5d00, pre-extraction)

Structure: top-level pure helpers/constants (1–266) + one factory closure
`createPersistentRuns` (268–4009) holding per-instance helpers (289–1124) and the returned
store object (1125–4009). The only module-level mutable state is
`changeListenersByDirectory` (239); everything else mutable is per-instance closure state
(`directory`, `file`, `authorize`, `actor`, `emit`, `localNodeId`, `defaultRunBudget`,
injected callbacks).

| Domain | Lines (symbols) | Internal deps on other domains | External importers | Extraction risk |
|---|---|---|---|---|
| Common primitives (misc-shared) | 26–43 patterns/`fail`/`input`/`integer`/`hash`/`sleepMs`; 227–229 `assertUuid`; 193–197 `fields`; 230–232 `recordOf` | imports only (`node:crypto` for `hash`) | none direct (private) | **Low** — pure; needed by sync validation and writer lineage, so they move to a shared leaf first |
| Store & transaction core | 268–362 (`tx`, `runOf`), 239–255 change registry, 760–789 `append`/`once`/`setupOf` | closure over `directory`/`file`/`authorize`/`emit`; `notifyRunsChanged`; lock + durable write | via factory only | **High** — per-instance state + cross-table invariants; stays (storage rewrite is a later package) |
| Multiplayer identity/roles/holder | 391–472 (`callerOf`, `grantsOf`, `roleOf`, `assertRole`, `holderParts`, `storedHolderId`, `isHolderCaller`, `holderLive`, `assertHolder`); consts 66–83 | `localNodeId` closure in `storedHolderId`/`isHolderCaller`; `actor` in `callerOf`; `presence` table in `holderLive` | `RUN_ROLES`/`PRESENCE_TTL_MS` via `a2a-protocol`, `rack-view` | **Medium** — `holderParts` pure; the `localNodeId` pair is parameterizable exactly like writer lineage (wave-2 candidate); role logic reads `db.grants` |
| Writer lineage | 473–498 (`writerOf`, `assertWriter`, `seedWriter`) | `integer` (primitives); `localNodeId` closure-only | none direct | **Low** — one closure variable, passed explicitly; wave-1 extract |
| Receipts: validate/canonicalize | 911–954 (`isPlainObject`, `closedKeys`, `validateSyncDecision`, `validateSyncViewReceipt`, `validateSyncReceipt`); canonical projection itself already lives in `run-snapshots.mjs` (`canonicalProjection`, `stateHashForEvents`) | primitives + `openCodeSessionId`/`openCodeMessageId` (already external modules) | none direct | **Low** once primitives are shared. **Audit correction:** `receiptCanonOf` does **not exist** at this head (0 hits); the canonicalize candidate is `validateSyncPacket`'s `stateHashForEvents` + `hash(packet.events)` checks (1094–1100), and the receipt validators above. Substitute accordingly |
| Receipts: mint | 3895–4009 `observe()` (incl. local `statusOf`/`resultOf`/`binding` 3906–3909) | `tx`, `append`/`once`, injected `observe*`/`findRackSession`/`resumeWorker`, telemetry `emit` | none direct | **High** — deeply closure-bound method; stays |
| Sync packet validation & export helpers | 903–1123 validation cluster (`validateSyncEventRecord`, `syncFollowupClass`, `validateSyncGrants`, `validateSyncVariants`, `validateSyncPacket`); export method `syncPacketState` 2290–2371 | validation: primitives, `variantBudgetOf`/`variantIdempotencyKey`/`RUN_ROLES`, external `stateHashForEvents`/`normalizeBudget`/`normalizeSchedulerConfig`. Export method: `tx`, `writerOf`, `hash` | `syncConflict`/`syncFollowupClass` also used inside `importSyncPacket` (2405+, 2550) — same file only | Validation **Low** (wave-1 extract); export method **Medium** (tx-bound, wave 2) |
| Send, turn reservation & decision gate | `reserveDelegation` 1163–1172, `reserveSendTurn` 1173–1184, `send` 2735–2770, `acceptDecision` 2771–2826, `replyWorker` 2827–2899 | `tx`, `registerFollowup`, `callerOf`/`assertRole`/`assertWriter`, telemetry | none direct | **High** — method-shaped, tx + identity closure; stays |
| Inbox & messages | `inbox` 2099–2128; `append` 760–765; follow/register 790–831, 1397–1430 | `tx`, `runOf`/`authorize`, `position` (257–266) | none direct | **High** (methods); `position` alone is pure but tiny |
| Memory hooks | top-level text helpers 113–191 (`oneLine`, `truncateBytes`, `lexicalTokens`, `memorySource`/`parseMemorySource`, `cleanActorScope`, `deriveRunSummary`); methods 2900–3268 | helpers: `redactSecrets` (external), `RUN_MEMORY_SUMMARY_MAX_BYTES`. Methods: `memoryWorkspaceFor` closure (372–379 `resolveMemoryWorkspace`), `tx`, memory store | none direct | Helpers **Low** (wave-2); methods **High** (workspace closure + cross-store tx) |
| Snapshot hooks | `runSnapshot` 2129–2174, `forkRun` 2175–2269 | `tx`, `canonicalProjection`/`stateHashForEvents` (external), `seedWriter`/`append`/`registerFollowup` | none direct | **Medium-High** — tx-bound methods; stays this wave |
| Spend marking (budget) | 832–902 (`budgetStateOf`, `markBudgetPausedInTx`, `emitBudgetMarking`); methods `budgetState`/`setBudget`/`markBudgetPaused` 1513–1587, `assertBudgetSpendable` 1641–1677 | `deriveSpend`/`evaluateBudget` (external `budget.mjs`), telemetry + safety audit in `emitBudgetMarking`, `tx` | none direct | **Medium** — `emit` would need explicit passing; wave 2 at earliest |
| Scheduler run listing | top-level 206–226 (`defaultSchedulerState`, `schedulerConfigOf`/`schedulerStateOf`); methods 1460–1512, `updateSchedulerState` 1760–1822 | external `mission-scheduler-config.mjs`; methods close over `tx`/`authorizeProjectOrNull` | none direct | Top-level pair **Low-Medium** (wave 2); methods stay |
| Variants | consts 45–51, `variantBudgetOf` 85–98; helpers 832–846; methods 1185–1396 | `hash`/`input`/`integer`; methods close over `tx`/`registerFollowup` | `variantIdempotencyKey` via `mission-supervisor` | Keys/`variantBudgetOf` **Low** (move with primitives); methods High |
| Approvals / self-edit & evals / semantic cache / presence-grant methods (misc) | helpers 499–759, 1678–1759; methods 1823–2098, 3269–3869 | heavy closure (`selfEditWorkspaceFor`, injected `runSelfEvals`, `tx`, `emit`) | none direct | **High**, except pure fragments (`approvalTargetHash` needs only `hash`/`input`) — wave 2+ |

Wave-1 gate (all must hold): no import back into `persistent-runs.mjs`; no per-instance
closure unless passed as a parameter; no cycle partner. On that test the extractable leaves
are: writer lineage (473–498, `localNodeId` → parameter), the sync/receipt validation
cluster (903–1123, needs the shared primitives + variant keys/`RUN_ROLES` moved first),
and those primitives themselves (26–42, 45–51, 67, 85–97, 227–229). Everything tx- or
callback-bound stays put.

### Part 2 — wave-1 extraction (this session, uncommitted)

Extracted (verbatim bodies; only dedent, `export` prefixes, and the two `localNodeId`
parameters below differ — verified line-for-line against HEAD modulo those transforms:
sync cluster 213/213 lines equal, writer trio 18/18 equal):

| New module | Lines | Moved from (d3d5d00) | Gate |
|---|---|---|---|
| `src/silka/runs/run-primitives.mjs` (50) | patterns/errors/`hash` 7–15; sync-node patterns 21–22; variant keys 29–30; `RUN_ROLES` 32; `variantBudgetOf` 34–46; `assertUuid` 48–50 | 26–36, 37–42, 45–51, 67, 85–97, 227–229 | imports only `node:crypto`; no state |
| `src/silka/runs/writer-lineage.mjs` (31) | `writerOf` 14–19; `assertWriter` 20–28; `seedWriter` 29–31 | 473–498 (comment + trio) | closure var `localNodeId` → explicit parameter; 11 `assertWriter(run)` and 3 `seedWriter(run)` call sites updated to pass it; error code/message/fields unchanged |
| `src/silka/runs/sync-validation.mjs` (234) | `syncConflict` 22; `validateSyncDecision` 27–36; `validateSyncViewReceipt` 37–43; `validateSyncReceipt` 44–65; `validateSyncEventRecord` 66–89; `syncFollowupClass` 90–121; `validateSyncGrants` 122–131; `validateSyncVariants` 132–159; `validateSyncPacket` 160–233 (`isPlainObject`/`closedKeys`/`isoStamp` stay module-private) | 903–1123 | pure over inputs; deps are primitives + pre-existing separate modules (`run-snapshots`, `opencode-observer`, `mission-scheduler-config`, `budget`) |

`persistent-runs.mjs` imports all three (one-way: new modules never import it — grep for
`persistent-runs` over `src/silka/runs/` returns **no matches**) and re-exports
`RUN_ROLES`, `variantBaseKey`, `variantIdempotencyKey`, so its public export list is
byte-identical in names (8, verified by import smoke). The now-unused `createHash` import
was dropped from `persistent-runs.mjs` (`hash` moved with the primitives).

Blocked / left in place, with the blocking dependency:

- **Store/tx core, journal `append`/`once`, all returned store methods** (inbox, send,
  reservations, decision gate, memory/snapshot/fork methods, sync export/import/failover,
  scheduler/presence/grant methods, observe/receipt mint): close over `tx`, `directory`,
  `authorize`, injected callbacks and the telemetry emitter — extraction would need a
  store-core carve-out, which is the later storage package, out of scope here.
- **Spend marking** (`emitBudgetMarking`): closes over the instance `emit` + safety audit;
  parameterizable but coupled to `budgetStateOf`/`tx` — wave 2 at earliest.
- **Holder helpers** (`storedHolderId`, `isHolderCaller`): same `localNodeId` closure as
  writer lineage, so parameterizable — deliberately not bundled this wave (different
  domain per the map); first wave-2 candidate.
- **Memory text helpers / scheduler top-level helpers / approval pure helpers**: pure but
  not needed by the wave-1 leaves; queued for wave 2 (below) rather than extracted for
  line count.

Wave-2 order recommendation: (1) holder identity helpers with `localNodeId` parameter;
(2) memory text helpers (113–191 at base) into `runs/memory-text.mjs`; (3) scheduler
config/state top-level helpers (206–226); (4) approval pure helpers
(`approvalView`/`expireApprovalRow`/`approvalTargetHash`/`approvalRequestKey`, needing
only primitives at 499–529); (5) spend-marking views with explicit `emit`; only then
method-bound domains, and only alongside the store-core/storage package.

Accounting (splitlines, this worktree): `persistent-runs.mjs` **4009 → 3731 (−278)**;
new modules: `run-primitives.mjs` 50, `writer-lineage.mjs` 31, `sync-validation.mjs` 234
(315 total). Whole `src/`: **36776 → 36813 splitlines, net +37** (181 tracked files, HEAD
vs working tree incl. the 3 new files). Honest framing: this wave is a boundary proof, not
a line saving — import blocks, module headers and the re-export list cost more lines than
the dedent/blank-line savings return, and no comments were deleted to pad the delta.
Public exports whose defining module changed: `variantBaseKey`, `variantIdempotencyKey`,
`RUN_ROLES` (all `persistent-runs.mjs` → `runs/run-primitives.mjs`, re-exported unchanged);
internal-only symbols moved: `writerOf`, `assertWriter`, `seedWriter`,
`validateSync*` (×7), `syncConflict`, `syncFollowupClass`, plus the primitives.

Verification (this session, this worktree):

- `node --check` clean on all 4 touched/new files.
- Import smokes (standalone per new module, then the entry):
  `primitives OK RUN_ROLES,assertUuid,fail,hash,input,integer,session,sha256Hex,syncNodeHolderPattern,syncNodeIdPattern,token,uuid,variantBaseKey,variantBudgetOf,variantIdempotencyKey,variantKeyPattern`;
  `writer OK assertWriter,seedWriter,writerOf`;
  `sync-validation OK syncConflict,syncFollowupClass,validateSyncDecision,validateSyncEventRecord,validateSyncGrants,validateSyncPacket,validateSyncReceipt,validateSyncVariants,validateSyncViewReceipt`;
  `persistent OK APPROVAL_KINDS,DEFAULT_APPROVAL_TTL_MS,PRESENCE_TTL_MS,RUN_MEMORY_SUMMARY_MAX_BYTES,RUN_ROLES,createPersistentRuns,variantBaseKey,variantIdempotencyKey`
  (same 8 names as base).
- Targeted: run-tools-contract + opencode-observer (upstream visibility) + run-invariants
  + feature-flags + persistent-runs + multiplayer + a2a-protocol + swarm-variants + budget
  = **69/69 pass**; run-sync family (5 suites) = **41/41 pass**.
- Full `npm test`: **759 tests · 758 pass · 1 skipped · 0 fail** — exactly the 759 base
  from §(e)/(d) (same single POSIX-symlink skip); no tests added, no expectations changed.
- No failure was attributed to base, so no clean-checkout isolation rerun was needed.

Files changed (uncommitted, this worktree only): `src/silka/persistent-runs.mjs`;
new `src/silka/runs/run-primitives.mjs`, `src/silka/runs/writer-lineage.mjs`,
`src/silka/runs/sync-validation.mjs`; this report append. No new npm dependencies;
no commits; `main` untouched.

---

## (g) TRIAGE-A4A-RUN-STORE — append-only log backend behind the run store (2026-12-10, branch triage/a-evidence @56a981b, uncommitted)

Goal: replace whole-file rewriting with an append-only log; proof = replay reproduces
state (T1–T3) and random kills lose nothing acknowledged (T4). The file backend stays
the **default** in this wave; the log backend is opt-in (`SILKA_RUN_STORE=log` or the
explicit factory option). Line numbers in the audit are at base `56a981b`; implementation
line numbers are working-tree post-change.

### (g.1) Audit of the store path at 56a981b

| Element | file:line at base |
|---|---|
| Factory `createPersistentRuns` | `src/silka/persistent-runs.mjs:238` |
| Store file path `path.join(directory,'runs.json')` | `persistent-runs.mjs:254` |
| Transaction helper `tx(fn)` (load→mutate→commit→notify) | `persistent-runs.mjs:259-325` |
| Load: `JSON.parse(fs.readFileSync(file))`, ENOENT→empty defaults, other read/parse errors → `E_STATE 'could not be read'` | `persistent-runs.mjs:263-268` |
| Shape validation + lazy additive tables (followups/setups/variants/memory/presence/grants/selfEdits/selfEditConfig/approvals/semanticCache), invalid → `E_STATE` | `persistent-runs.mjs:269-312` |
| Commit: iff mutator returns `changed:true`, `writeDurableJson(file, db)` and `committed=true` | `persistent-runs.mjs:313-317` (rewrite site **315**, the only `runs.json` rewrite in the store) |
| Atomic write + fsync: tmp `wx 0o600`, write, `fsyncSync`, `renameSync`, tmp cleanup; **no directory fsync** | `src/silka/lock.mjs:232-240` |
| Lock: `withFileLock(file+'.lock')` — `wx` create, `{pid,startedAt}` JSON, 1 s mtime renewal, 20 s timeout, stale after 8 s mtime with pid-liveness/start-time check, single-breaker stale claim | `persistent-runs.mjs:262`; `lock.mjs:145-185` (dead-owner at `lock.mjs:89-100`, break lock `110-134`) |
| Change listeners: process-local registry per resolved directory (`changeListenersByDirectory`), registration via `onChange` option and `subscribe()` | `persistent-runs.mjs:203-225`, `:255-258`, `:851-856` |
| Listener firing point: after lock release, iff `committed`, `notifyRunsChanged(directory)`; throwing listeners swallowed per listener | `persistent-runs.mjs:319-324` (call at `:323`, swallow at `:223`) |
| Directory creation `mkdirSync(directory,{recursive:true,mode:0o700})` per tx | `persistent-runs.mjs:260` |
| `changed:true` sites recount | **33 code sites** (34 grep hits incl. the comment at `:449`) |
| `tx(` call sites recount | **73 call sites** (74 hits incl. the definition at `:259`): lines 351, 747, 862, 883, 921, 986, 1024, 1061, 1083, 1133, 1168, 1187, 1217, 1238, 1247, 1284, 1313, 1328, 1369, 1415, 1456, 1524, 1574, 1621, 1630, 1665, 1714, 1745, 1780, 1825, 1855, 1908, 1995, 2015, 2102, 2427, 2466, 2513, 2565, 2606, 2612, 2640, 2701, 2715, 2799, 2833, 2843, 2886, 2963, 3007, 3055, 3077, 3082, 3107, 3117, 3145, 3162, 3195, 3204, 3252, 3261, 3308, 3312, 3344, 3353, 3406, 3455, 3503, 3510, 3544, 3597, 3641, 3676 |

Observable semantics the new backend must (and does) preserve:

- **All-or-nothing transactions:** if the mutator throws, nothing is written and the
  mutator's error propagates. (Pre-existing caveat unchanged: side effects the mutator
  itself performs inside the tx, e.g. the memory-store append at
  `persistent-runs.mjs:277-285` post-change, are not rolled back — the documented
  cross-store crash window.)
- **Changed-gating:** only `changed:true` writes and notifies; unchanged (incl.
  read-only/idempotent-replay) transactions write nothing, notify nobody, and return
  the mutator's `value` by reference as before.
- **Listener notification after commit:** exactly once per committed tx, synchronously
  after lock release and after the durable commit; never on failed writes; listeners
  may re-read the store re-entrantly; a throwing listener never breaks the mutation.
- **Lock behavior across processes:** same lock file (`runs.json.lock`), same
  create/timeout/stale-break semantics in both backends (one shared `withFileLock`).
- **Load tolerance:** absent file mid-anything is safe because every load happens under
  the lock and the file backend replaces by rename (no absent window except a
  never-created store → empty defaults); corrupt/unreadable → `E_STATE`, file untouched;
  lazy tables are added in memory and only persist on the next changed write.

### (g.2) Storage interface (`src/silka/runs/run-store.mjs`, new)

`createRunStore({directory, runStore, env, onCommit})` (`run-store.mjs:288`) returns
`{backend, directory, transact, load}`; the factory in `persistent-runs.mjs` now builds
one store (`persistent-runs.mjs:262-270`) and its `tx(fn)` delegates mechanically
(`persistent-runs.mjs:267-269`); the file backend's load/normalize/write moved verbatim
(codes/messages) into `normalizeRunsState` (`run-store.mjs:96`), `loadFileLocked`
(`:400`) and the unchanged `writeDurableJson`. Contract (also stated in the module
header): mkdir 0o700 → same lock → load+normalize → `fn(db)={value,changed}` → if
changed, durable commit before return → after lock release, `onCommit` exactly once
(errors swallowed) → return `value`. `load()` (`:487`) is a read-only recovery load
returning `{state, seq}` (`seq:null` for file). Selection: explicit factory option
`runStore` (`'file'|'log'` or `{backend, compactionThresholdBytes, onCompactionStep}`,
`resolveRunStoreSpec` `:259`) wins over env `SILKA_RUN_STORE` (`'log'`→log;
unset/`'file'`→file; anything else → `E_INPUT`). A diagnostics accessor
`runStoreSeq()` was added to the store's public object (`persistent-runs.mjs:803`,
additive only). A2 feature flags are connector-level and untouched; they behave
identically under both backends (feature-flags suite green, below).

### (g.3) Log backend layout, framing, commit and recovery protocols

Layout beside `runs.json` in the store directory (`run-store.mjs:40-80` header):
`runs.log` (append-only frames), `runs.snapshot.json` (compaction snapshot
`{version,seq,sha256,state}`), `runs.json.lock` (shared lock), `runs.json` (genesis
evidence; the log backend never writes it after import).

- **Frame format** (`encodeFrame:232`, `parseFrameAt:243`): `uint32BE payloadLength ||
  sha256(payload) [32 bytes, full] || payload` (UTF-8 JSON `{seq,kind,...}`).
  Kinds: `genesis` (seq 0, full imported state), `delta` (seq prev+1, path-based
  set/delete `ops`, objects by sorted keys, arrays index-wise with descending tail
  deletes — `diffInto:159`, `applyOps:211`), `snapshot` (seq prev+1, full state).
  The delta-vs-snapshot choice is per record: snapshot when the delta payload exceeds
  `0.5 ×` full-state JSON size (`DELTA_SNAPSHOT_FRACTION:85`), **or** when delta
  self-verification (apply to a pre-image clone, order-insensitive deep-equal against
  the JSON-round-tripped post state) fails — a delta that cannot reproduce the post
  state is never shipped. Deltas shipped; no property failure forced the fallback.
- **Genesis:** first log open with no snapshot and no non-empty log imports `runs.json`
  (or empty defaults) as the base at seq 0; the genesis frame is appended in the same
  single write as the first *changing* commit (read-only txs write nothing, as today).
- **Commit** (`commitLogLocked:425`): serialize all frames of the transaction into ONE
  buffer, ONE `writeSync` append, `fsyncSync`, close — only then acknowledge (return +
  `onCommit`). A short write throws `E_STATE` unacknowledged (partial bytes are a torn
  tail for the next recovery). Post state is JSON-round-tripped before diffing so the
  log reproduces exactly what the file backend would reload (undefined/NaN/-0 parity).
- **Recovery** (`loadLogLocked:328`): snapshot (checksum-verified; mismatch → `E_STATE`)
  is the base at its seq; frames `seq ≤ snapshotSeq` are validated then skipped; frames
  from `snapshotSeq+1` apply in order with strict seq continuity. No snapshot → first
  frame must be genesis seq 0 (`loadLogLocked` rejects otherwise). Torn tail (incomplete
  frame, or bad checksum/JSON on a frame ending at EOF) truncates to the last good
  offset + fsync and proceeds. Corruption on a non-last frame, seq gaps, invalid
  delta/genesis payloads → typed `E_STATE` naming the byte offset (`err.offset`),
  file untouched, no partial state served.
- **Compaction** (`compactLogLocked:410`, after a committed append pushes `runs.log`
  past `compactionThresholdBytes`, default **4 MiB** `:84`): write snapshot temp +
  fsync → rename + directory fsync → write empty temp log + fsync → rename over
  `runs.log` + directory fsync. Directory fsync is best-effort (EPERM on win32).

Compaction crash invariants (snapshot rename is the atomic commit point; hooks fired
at each named step):

| Crash point | On-disk state | Recovery invariant |
|---|---|---|
| Before snapshot rename [`beforeSnapshotRename`, after temp fsync] | Old snapshot (or none) + full log; temp orphan ignored | Old precedence replays the full log; state = pre-compaction state |
| After snapshot rename, before log replacement [`afterSnapshotRename`] | New snapshot seq S + old log (frames ≤S, none >S yet) | Snapshot state at S; frames ≤S skipped after validation; converges to the same state (T6) |
| After log replacement [`afterLogReplace`] | Snapshot S + empty log | Snapshot state; next record continues at S+1, no genesis needed |

### (g.4) Per-test results (`test/run-store-log.test.mjs`, new, 8 tests)

| Test | Verdict | Evidence |
|---|---|---|
| T1 file backend round-trip | **PASS** | scripted public sequence (open/send/observe-terminal/accept/heartbeat/budget/halt/scheduler/inbox/snapshot/evidence), reopen deep-equal public state + per-run `stateHash`, raw file byte-identical across read-only reopens, listener fires once per commit / never on read or failed tx, no `runs.log` written |
| T2 log vs file twin | **PASS** (6/6 repeat runs) | same sequence on both backends: normalized-id traces deep-equal, per-run `stateHash` equal, reopen captures deep-equal; env `SILKA_RUN_STORE=log` selects log, explicit `'file'` option overrides env |
| T3 property, 200 seeds | **PASS** (46.5 s segment) | seeded mulberry32 sequences (open/send/observe pending+terminal/accept/heartbeat/halt+budget markings/node failover with retire), snapshot captures equal at every reopen point (every op already uses a fresh instance), final `recoverLogState` raw state deep-equals live public snapshots per run/event |
| T4 kill fault injection | **PASS, 12/12 trials** (12.6 s segment) | child commits sequentially, ack line `(seq,runId,n)` append-aligned after each durable commit; parent SIGKILLs at seeded delays after first ack; every trial: reopened `seq ≥` last acked, journal texts exactly the durable prefix `kill-msg-1..seq-1`, at most one durable-but-unacked commit past the ack file |
| T5 torn tail | **PASS** | log truncated mid-last-record → recovery drops only it, state deep-equals previous commit, log size = last good offset |
| T6 compaction | **PASS** | threshold 1024 B: snapshot appears, log shrinks vs pre-compaction size, compacted == uncompacted twin (normalized + `stateHash`) and reopen-equal; failpoint `afterSnapshotRename` throw → discard instance → recovery converges to twin and keeps committing identically |
| T7 genesis migration | **PASS** | file-built store reopened under log: public state preserved exactly, `runs.json` bytes untouched, first frame is genesis seq 0 whose state deep-equals the original file JSON, first log commit is seq 1 |
| T8 mid-log corruption | **PASS** | byte flipped in a non-last record payload → open fails `E_STATE` with `err.offset` + message naming the offset, log bytes unchanged after the failed open (no silent truncation) |

### (g.5) Measurement (`node evals/perf/run-store-log.mjs`, artifacts `evals/perf/run-store-log.{md,json}`)

Method: fresh 500-event corpus per arm/run via public API (250 sends + 250 terminal
observes, sync-transport 500-event shape), 5 warmup sends discarded, 25 timed sends per
backend per run, order rotated per pair; **two full runs** in the artifact. Counters
and medians (this Windows host, Node v24.22.3):

| Run | File latency median (spread/p95) | Log latency median (spread/p95) | File B/commit | Log B/commit |
|---|---|---|---|---|
| 1 | 13.63 ms (11.94 / 21.01) | 40.52 ms (22.75 / 49.01) | 376185 | 492 |
| 2 | 15.14 ms (15.11 / 22.13) | 40.36 ms (18.04 / 49.46) | 376185 | 492 |

Plainly: **improves** — rewrite churn (492 B appended vs 376185 B rewritten per
commit at ~505 events, ratio 0.001, i.e. 99.9% less written per commit) and torn-tail
tolerance (a partial last record is truncatable without touching acknowledged history;
the file backend's window is a whole-file rename). **Does not improve** — commit latency
at this corpus: the log arm is ~2.7–3.0× *slower* (40 ms vs 14–15 ms median) because
every transaction still pays a full load-under-lock (replay of all frames since the
snapshot, plus pre-image clone, diff and self-verification) — profiling this session
puts log replay at ~18 ms vs ~6 ms for the file parse at 500 events, and generation
cost 16.6–18.3 s (log) vs 9.3–9.7 s (file) for the same 500 untimed ops. Honest bytes
note: at 505 events the adaptive choice ships deltas (492 B median appends); the small
initial commits against a tiny state ship snapshot records under the 0.5 rule, which is
why early frames are full-state sized — if every record were a snapshot, bytes/commit
would be the whole state again and only the torn-tail property would improve.

### (g.6) Verification counts (this session, this worktree)

- `node --check` clean on `run-store.mjs`, `persistent-runs.mjs`, the new test and the bench script.
- Targeted: feature-flags + run-invariants + persistent-runs + run-fault-injection **36/36**;
  run-sync family (5 suites) **41/41**; adjacent persistent set (decision-gate,
  send-reservation, event-driven-wake, run-snapshots, run-memory, mission-supervisor,
  multiplayer, budget, swarm-variants, self-edit, a2a) **87/87** — all at default env
  (feature flags keep their semantics; file backend byte-behavior unchanged).
- New suite alone: **8/8** (segment timings: T3 46.5 s, T4 12.6 s, others <1 s each).
- Full `npm test`: **767 tests · 766 pass · 1 skipped · 0 fail** (176.5 s) — exactly the
  759 base + the 8 new tests; same single POSIX-symlink skip as base.

Files changed (uncommitted, this worktree only): `src/silka/persistent-runs.mjs`
(rewired to the store interface), new `src/silka/runs/run-store.mjs`,
`test/run-store-log.test.mjs`, `evals/perf/run-store-log.mjs` + its
`run-store-log.{md,json}` artifacts, this report append. No new npm dependencies
(`node:crypto`/`node:fs` only in the new module); no commits; `main` untouched.

### (g.7) Residuals

- **Default flip stays file** — switching the production default to log is a later wave
  decision, deliberately out of this package.
- **Latency:** no instance cache or incremental tail replay yet; replay cost grows with
  log-since-snapshot (bounded by the 4 MiB compaction threshold + snapshot load). A
  validated cache (stat-keyed under the lock) or O(tail) replay is required before any
  default flip, plus a 5k-event bench.
- **Cross-process wake:** `watch-wake.mjs` filters `fs.watch` to `runs.json`; in log mode
  watcher processes get no event-driven wake from log appends (labeled fallback poll
  only) until the filter learns `runs.log`/`runs.snapshot.json`. Process-local listeners
  are preserved in both backends.
- **Backend is a per-directory decision:** flipping a log directory back to the file
  backend without importing the log would serve only the stale genesis `runs.json`;
  no reverse import is included (or silently implied).
- Lock-free external readers of `runs.json` see genesis-stale content in log mode (all
  in-tree consumers use the store API; verified by grep of `runs.json` readers).
- Directory fsync is best-effort (EPERM on Windows); rename atomicity carries the
  snapshot/log replacement there.

---

## (h) TRIAGE-A4B-LOG-CACHE-FLIP — validated cache, incremental replay, wake fix, measured flip decision (2026-12-10, branch triage/a-evidence @220494c base, uncommitted)

Goal: earn the log default only with measured latency parity and a working wake path.
Pre-registered rule (locked before measuring, unchanged after): flip the default to log
**only if** (1) after the cache work the log median commit latency is at most 1.25× the
file median in **both** of two full reruns of `evals/perf/run-store-log.mjs`, **and**
(2) the full suite passes at the flipped default, **and** (3) the event-driven wake path
works under log default proven by the wake suites at default env. Otherwise keep
`file`, ship the cache as a log-mode improvement, record NOT-FLIPPED with numbers.
**Verdict: NOT-FLIPPED** (step 1 fails; arithmetic in (h.4)). Default remains `file`
(unset `SILKA_RUN_STORE` → file); `SILKA_RUN_STORE=log` still opts in.

### (h.1) Diagnosis: where log commit time went at the ~505-event shape (before the cache)

Scratch instrumentation (temp script, not committed) at a 500-event corpus through the
public API (state JSON 373,650 B; `runs.log` 486,890 B; seq 516), medians of 15–25 runs,
Windows/Node v24.22.3, measured **before** any cache change. Cross-checks against the
A4a artifact medians (file 13.63/15.14 ms, log 40.52/40.36 ms at the same shape):

| Component (per transaction unless noted) | Measured median | Note |
|---|---|---|
| Lock acquisition only (`withFileLock` noop) | ~1.9–2.0 ms | Identical both backends; not the gap. |
| File load-under-lock (fresh `load()`: lock+read+parse+clone-on-return) | 11.1–12.6 ms | `readFileSync runs.json` 0.7 ms; `JSON.parse` 373 KB 2.7–3.0 ms; remainder is the clone `load()` returns. |
| Log load-under-lock (fresh `load()`) | 22.8–27.8 ms | **Replay proper ≈15–20 ms** (subtract lock ~2 ms and return-clone ~5 ms); consistent with A4a's ~18 ms probe. Reading the 487 KB log itself is 0.5 ms — the cost is per-frame sha256 + JSON.parse + `applyOps` + normalize over ~516 frames. |
| Whole-state clone (`JSON.stringify`+`parse`, 373 KB) | 4.8–5.5 ms each | `stringify` 1.6–1.9 ms + `parse` 2.7–3.4 ms. Log commit paid **three** (pre-image, post-state, verify clone) ≈15–16 ms. |
| `diffState` for a send-shaped mutation (2 ops) | 4.6–6.0 ms | Whole-state traversal to find two ops; dominant remaining cost after the cache (see (h.4)). |
| Delta self-verification | apply-to-clone 5.6 ms (clone-dominated) + `jsonEqual` 1.75 ms | Stringify-equality alternative measured 3.5 ms; `jsonEqual` kept. |
| Append 492 B + fsync (open/write/fsync/close) | 2.1–2.6 ms | vs append 376 KB 2.6–3.3 ms: fsync fixed cost dominates, size saving is small in latency. |
| File rewrite `writeDurableJson` (stringify 376 KB + write + fsync + rename) | 7.9–8.3 ms | The file backend's whole commit payload cost; log saves only ~5 ms here. |

**Dominant cost, stated plainly:** at ~505 events the A4a log commit (~40 ms) was
~15–20 ms full replay per transaction plus ~15–16 ms of three whole-state JSON clones,
plus ~5 ms diff and ~2 ms verify-equal — roughly 35 ms of CPU traversal before the
~2 ms append+fsync and ~2 ms lock that both backends share. The file commit pays one
parse (~3 ms) + one stringify/write (~8 ms) instead. A cache that only removes replay
still leaves log ≈ file + diff + verify − IO-saving ≈ 1.4× (confirmed in (h.4)).

### (h.2) Validated cache with incremental replay (`src/silka/runs/run-store.mjs`)

Per-instance cache (one per `createRunStore` closure; **not** module-shared, so two
instances in one process converge through validation, never through shared memory, and a
second fresh instance always full-replays). Contract, also in the module header:

- **Validation per load, under the existing lock.** Cache key = snapshot identity
  (`dev:ino:size:mtimeMs:ctimeMs` of `runs.snapshot.json`; the snapshot seq is bound to
  that stat — a compaction rename changing seq changes the stat, and the cached seq is
  the seq validated against that stat) **and** log tail position (byte size ==
  validated `logBytes`, seq == cached seq, plus sha256 of the last frame's bytes when
  that frame is ≤64 KiB — `tailHashMatches`, `loadLogLocked` at `run-store.mjs:571,584`).
  Exact match → serve. Snapshot match with a **longer** log → incremental replay
  (`loadLogIncremental:510`): read only bytes after the cached offset, expect
  seq = cached+1..., apply, handle a torn tail exactly as a full load (truncate+fsync).
  **Any other mismatch** (snapshot changed, log shrank — compaction replacement or
  another writer's torn-tail truncation — tail-hash mismatch, incremental failure)
  discards the cache and falls back to full replay (`loadLogLockedFull`). A same-size
  rewrite of a non-last frame is outside this key's strength by design (see residuals).
- **Mutators never see the cached object.** A cache hit hands the transaction
  `JSON.parse(stateJson)`; `stateJson` is built lazily (first hit-clone or first commit),
  so fresh-instance read-only loads pay no extra serialize — measured: a 20-seed T3-shape
  slice ran 253 ms/seed with the final cache vs 295 ms/seed on the A4a code. On a fresh
  full load the mutator **does** receive the cached object itself (alias, `_pre === db`);
  the transaction then clones a pre-image first and restores the cache object from it if
  the mutator throws or reports `changed:false` (`transact`, alias restore), so neither
  outcome can pollute the cache with uncommitted mutations.
- **Commit path reductions** (same safety properties as A4a): the pristine cached object
  is the diff base (no pre-image clone on hits); verification applies ops to that
  disposable base in place and requires `jsonEqual` against the mutator output (or exact
  serialization equality) — on success the applied base **is** the new cached state (no
  verify clone, no post-state clone; `postJson` stringify is computed once and reused
  for the snapshot-fraction check and the cache's next `stateJson`). On verify failure
  the base is discarded for `JSON.parse(postJson)` and a snapshot record ships, exactly
  as A4a. Diffing the raw mutator output is JSON-normalized (undefined/function/symbol
  object properties drop, array elements become null — what a file reload would serve).
  **Any** commit throw (short append, compaction failpoint) invalidates the cache.
- **`cache:false` factory knob** (`resolveRunStoreSpec:327`, boolean-validated): forces
  full replay on every load with the cache never populated — the off-twin for T11 and an
  operational escape hatch. File backend ignores it. Default remains cache-on.
- Diff traversal micro-opt with identical semantics: mutable path push/pop instead of
  per-node array copies, and object keys in document order (a's keys, then b-only keys)
  instead of A4a's sorted order — object ops are independent, replay applies the stored
  order deterministically, twin stores from the same disk state generate the same order
  (T2/T11 green). Header comments updated accordingly.

**Lock-free readers in log mode (unchanged semantics, now audited by file:line).**
`runs.json` in log mode is genesis evidence only: a migrated store keeps its genesis
bytes forever; a fresh log store never writes `runs.json` at all. Any lock-free reader
therefore sees genesis-stale bytes or ENOENT — never current state. In-repo audit:
the **only** `src/` reader of `runs.json` content is the store's own genesis import
under the lock (`run-store.mjs:335,340`, used at `:432,494,621`); a grep for direct
`readFileSync(...runs.json...)` in `src/` finds no other reader. Watch/supervisor paths
never read the file: they wake via `createStoreWatchWake` (fixed in (h.3):
`run-followup.mjs:250`, `mission-supervisor.mjs:1138`, `mission-scheduler.mjs:705`,
`rack-view.mjs:944`, `run-sync-loop.mjs:701` — all pass only `{directory}` and now get
the multi-file default) and read state through the bridge store API
(`silka_run_*` calls under the store lock). **No in-repo production reader is worsened
by log mode.** Test-only direct `runs.json` readers exist (e.g.
`test/decision-gate.test.mjs:46`, `test/run-invariants.test.mjs:142,451`,
`test/run-snapshots.test.mjs:128-129`, `test/self-edit.test.mjs:45`,
`test/run-sync.test.mjs:117-118` and siblings) — they assert the file layout and would
need per-file updates **if** a future flip earns it; under this NOT-FLIPPED verdict no
expectation changes and none were touched.

### (h.3) Wake path (`src/silka/watch-wake.mjs`)

`createStoreWatchWake` (`watch-wake.mjs:123`) now defaults to filtering on
`STORE_WATCH_FILE_NAMES` (`:42` = `runs.json`, `runs.log`, `runs.snapshot.json`, names
imported from `run-store.mjs` so the layout has one source). Legacy single-name
`fileName` still works; new `fileNames` array overrides. Log appends and compaction
renames (snapshot rename + log replacement) therefore wake cross-process watchers;
the lock file remains filtered out, and the 25 ms debounce coalesces append+compaction
churn in one transaction into one notify. Startup/label text updated in
`run-followup.mjs:258`, `mission-supervisor.mjs:1146`, `mission-scheduler.mjs:713`,
`rack-view.mjs:951` (plus three file comments). Proof: T12 (child process append wakes
the gate with kind `event`, parent's cached instance converges) and the full
event-driven-wake suite run at `SILKA_RUN_STORE=log` env: **10/10 pass** (its T6 child
writer then runs at log default and wakes via `runs.log`).

### (h.4) Measurement and flip decision (rule applied mechanically)

Before column is A4a §(g.5) (`evals/perf/run-store-log.mjs`, two runs, ~505 events):

| Source | Run | File median ms | Log median ms | Log/file ratio | Threshold log max (1.25×file) | Bytes/commit file/log |
|---|---|---|---|---|---|---|
| A4a (before) | 1 | 13.63 | 40.52 | 2.973 | — | 376185 / 492 |
| A4a (before) | 2 | 15.14 | 40.36 | 2.666 | — | 376185 / 492 |
| A4b intermediate* | 1 | 16.55 | 23.77 | 1.436 | 20.69 | 376185 / 492 |
| A4b intermediate* | 2 | 16.53 | 24.87 | 1.505 | 20.66 | 376185 / 492 |
| A4b rerun 1 | 1 | 40.49 | 43.56 | 1.076 | 50.61 | 376185 / 492 |
| A4b rerun 1 | 2 | 110.06 | 80.41 | 0.731 | 137.57 | 376185 / 492 |
| A4b rerun 2 | 1 | 25.31 | 32.75 | **1.294** | **31.64 (log 32.75 over)** | 376185 / 492 |
| A4b rerun 2 | 2 | 74.06 | 88.51 | 1.195 | 92.58 | 376185 / 492 |

*First post-cache invocation (before the no-sort diff tweak), at host load close to the
A4a baseline (generation 10.8–11.2 s file / 12.6–13.5 s log vs A4a 9.3–9.7 / 16.6–18.3 s):
the least-distorted paired evidence. The two formal reruns above ran under heavy host
contention from other sessions (generation 21–105 s in both arms, spreads 166–1526 ms —
6–10× the A4a spreads), which distorts both arms, the file arm more (fresh temp-file
creation per rewrite). One further exploratory invocation under the same contention also
exceeded 1.25 in one run (31.08/24.46 = 1.271). Artifacts `evals/perf/run-store-log.{md,json}`
in this worktree hold rerun 2; rerun 1 numbers are quoted from its stdout copy above.
Bytes are unchanged from A4a (492 B appends vs 376185 B rewrites): the cache changed
latency, not the wire shape. Log generation at the intermediate measurement: 13.5/12.6 s
vs file 11.2/10.8 s (A4a: 16.6–18.3 s vs 9.3–9.7 s) — the cache also improved generation,
without reaching parity.

Rule applied step by step:

1. **Latency ≤1.25× in BOTH reruns — FAIL.** Rerun 1 passes both runs (1.076, 0.731);
   rerun 2 run 1 fails (32.75 > 31.64 = 1.25×25.31, ratio 1.294). The least-distorted
   intermediate measurement also fails both runs (1.436, 1.505). The threshold was not
   moved. (Rerun 1's pass rests on contention-inflated file medians of 40–110 ms against
   a 13–16 ms uncontended baseline, so it is not credible parity evidence either way.)
2. Full suite at flipped default — **not applicable / not run as a flip gate** (step 1
   already fails; no default was flipped, so no layout expectations changed). The full
   suite at the resulting (file) default is green — see (h.6).
3. Wake at log default — **proven anyway** (T12 + wake suite 10/10 at
   `SILKA_RUN_STORE=log`, (h.3)), so wake is not the blocker; latency is.

**Decision: NOT-FLIPPED.** `resolveRunStoreSpec` default unchanged (unset/`file` →
file). The validated cache + incremental replay + wake filter ship as log-mode
improvements only (`SILKA_RUN_STORE=log` or `{backend:'log'}` opt-in).

### (h.5) New tests (`test/run-store-log.test.mjs`, T9–T12; suite now 12 tests)

| Test | Verdict | Evidence |
|---|---|---|
| T9 cache validation, second instance | **PASS** | Cached instance A warm; B appends `b-one`; A reads `[a-one, b-one]` (incremental, never stale); A appends `a-two` on top; B and a fresh full-replay instance converge to identical public state. |
| T10 alternating two-process commits | **PASS** | Cooperative child (turn files): 6 rounds parent/child sends against one shared log store; after every child append the parent's long-lived cached instance reads the exact alternating prefix; child acks durable seq each round; fresh replay equals parent view. |
| T11 cache on vs off twins, 24 seeds | **PASS** | T3 mulberry32 approach at 24 seeds (vs T3's 200): same seeded sequence on cache-on (one long-lived instance) and cache-off (`cache:false` + fresh instance per op, full replay) twins; normalized captures at every reopen point and final per-run `stateHash` identical. |
| T12 wake under log backend | **PASS** | `createStoreWatchWake` on a log store; child process appends via the log backend; gate wakes with kind `event` (25 ms debounce, not the 15 s fallback); parent cached instance then reads the child's message. |

Added runtime (final full-file run this session): T9 0.19 s, T10 1.31 s, T12 0.92 s,
T11 12.6 s — **≈15 s added** (T11 dominates; it is the bounded-seed twin required by the
brief). Pre-existing T3 70.8 s, T4 13.6 s in the same run.

### (h.6) Verification counts (this session, this worktree, uncommitted)

- `node --check` clean on all touched files: `run-store.mjs`, `watch-wake.mjs`,
  `run-followup.mjs`, `mission-supervisor.mjs`, `mission-scheduler.mjs`, `rack-view.mjs`,
  `run-sync-loop.mjs`, `test/run-store-log.test.mjs`.
- Targeted at default env (unset `SILKA_RUN_STORE`): `run-store-log` **12/12**;
  feature-flags + event-driven-wake + run-invariants **31/31**; sync family
  (run-sync, run-sync-network, run-sync-tls, run-sync-autosync, run-sync-autosync-net)
  **41/41**.
- Extra evidence at log env: event-driven-wake at `SILKA_RUN_STORE=log` **10/10** (the
  suite itself carries both backends through factory/default env without leakage; T12
  covers the log wake explicitly regardless of default).
- Full `npm test` at the resulting default (file, env unset): **771 tests · 770 pass ·
  1 skipped · 0 fail** — exactly the 767 A4a base + the 4 new tests; same single
  POSIX-symlink skip as base. No full suite at log default was required: the flip rule
  failed at step 1, so no defaults or layout expectations changed (and therefore no
  `SILKA_RUN_STORE=file` rollback run either — file **is** the resulting default).
- Scratch diagnosis/T3-slice scripts lived under the OS temp dir; nothing from them is
  committed. No new npm dependencies. No commits; `main` untouched; live services and
  real `~/.config/silka` untouched (all stores temp dirs; perf script isolates its env).

Files changed (uncommitted, this worktree only): `src/silka/runs/run-store.mjs`
(validated cache, incremental replay, commit-path clone/verify reductions, `cache`
option), `src/silka/watch-wake.mjs` (multi-file watch default), startup-label/comment
updates in `run-followup.mjs`, `mission-supervisor.mjs`, `mission-scheduler.mjs`,
`rack-view.mjs`, `run-sync-loop.mjs`; `test/run-store-log.test.mjs` (T9–T12);
`evals/perf/run-store-log.{md,json}` artifacts (rerun 2); this report append.

### (h.7) Residuals

- **Default stays file.** The flip was not earned on latency (rule step 1): after the
  cache, a same-instance log commit still pays whole-state diff + verify-equal
  traversals (~6–7 ms at 505 events) that the file backend never pays, only partly
  offset by writing 492 B instead of 376185 B (fsync fixed cost dominates the append).
  Re-measuring on a quiet host is required before any future flip attempt — the two
  formal reruns here ran under 6–10× contention vs the A4a baseline and the threshold
  must not be re-litigated against distorted medians. A 5k-event bench (carried from
  A4a) remains unmeasured.
- **Cache locality:** the cache pays off for long-lived store instances (the bridge /
  supervisor topology and the perf arm). Fresh-instance-per-transaction callers (the
  T3 test pattern) still full-replay — by design, since a shared module cache would
  have to trust stat keys computed by other instances in-process; measured no worse
  than A4a on that pattern (253 vs 295 ms/seed on a 20-seed slice).
- **Lock-free readers** see genesis-stale or absent `runs.json` in log mode (see the
  audit in (h.2)); semantics unchanged from A4a and no production reader is worsened.
  The test-only direct readers listed there are the exact files a future earned flip
  must update — enumerated here so that package need not rediscover them.
- **Validation strength:** the cache key is the prescribed snapshot-identity +
  size/seq (+ last-frame hash ≤64 KiB). A same-size corruption of a non-last frame by
  a writer bypassing the lock protocol is not detected on a cache hit (a fresh
  instance still fails closed with `E_STATE` + offset, T8). Whole-log hashing per load
  would defeat the cache and was deliberately not done.
- **Reverse migration still absent:** flipping a log directory back to the file
  backend serves only the stale genesis `runs.json`; no reverse import exists or is
  implied. Rollback remains `SILKA_RUN_STORE=file` on directories that were never
  log-opened, or staying on log explicitly.
- Directory fsync remains best-effort (EPERM on Windows), as in A4a.

---

## (i) TRIAGE-A3-SPLIT-WAVE2 — behavior-preserving extraction of the queued pure domains (2026-12-10, branch triage/a-evidence @4925787, uncommitted)

Goal: continue shrinking the monolith in the wave-2 order of §(f) (lines 616–621 at
base; ranges recounted at this head). Public behavior identical: no error code, message,
schema or export-shape changes, no test edits, no flag/storage/wake changes, no new
dependencies. Head verified before editing: `4925787` on `triage/a-evidence`, clean tree.
Canonical projection was **not** re-extracted (it already lives in `run-snapshots.mjs`).

### (i.1) Per-domain verdicts, in brief order

| # | Domain | Verdict | Destination / blocking dependency |
|---|---|---|---|
| 1 | Holder identity (`storedHolderId`, `isHolderCaller`, `holderParts`, `holderLive`, `assertHolder`, + `heldError`) | **Extracted** | New `src/silka/runs/holder-identity.mjs` (choice below); `localNodeId` → explicit parameter |
| 2 | Memory text helpers | **Extracted** | New `src/silka/runs/memory-text.mjs` |
| 3 | Scheduler config/state top-level helpers | **Extracted** | New `src/silka/runs/scheduler-helpers.mjs` (collision check in (i.2)) |
| 4 | Approval pure helpers (+ `approvalBlocked`/`throwApprovalBlocked`) | **Extracted** | New `src/silka/runs/approvals.mjs` |
| 5 | Spend-marking views (`budgetStateOf`, `markBudgetPausedInTx`, `emitBudgetMarking`, + `budgetRecordsOf`) | **Extracted** — parameterization is clean (detail in (i.2)) | New `src/silka/runs/spend-marking.mjs`; `now`/`append`/`emit` are explicit parameters, no back-import |

Domain 1 destination choice: a **separate** `holder-identity.mjs`, not an extension of
`writer-lineage.mjs`. Writer lineage is the cross-node write-epoch domain
(`writerOf`/`assertWriter`/`seedWriter`, 31 lines, imports only `integer`); holder
identity is the multiplayer CAS/presence domain and also owns `PRESENCE_TTL_MS` and
`db.presence` reads. One file per domain keeps exports clear; both share the same
`localNodeId`-as-parameter pattern. `PRESENCE_TTL_MS` moved with `holderLive` (its
only internal consumer besides presence pruning in the store, which now imports it)
and is re-exported by `persistent-runs.mjs`, so external importers
(`a2a-protocol.mjs`, `rack-view.mjs`) see no change.

### (i.2) Extraction detail and leaf-test evidence

- **Holder** (was closure lines 344–386 at this head, dedented): `storedHolderId(effective, localNodeId)`,
  `isHolderCaller(run, caller, localNodeId)`, `assertHolder(db, run, caller, atMs, localNodeId)`;
  `holderParts`/`holderLive` signatures unchanged. 7 `assertHolder(... Date.parse(now()))`
  call sites and 1 `storedHolderId(effective)` site updated to pass `localNodeId`.
- **Memory text** (top-level 72–163 at this head, incl. the domain comment):
  `RUN_MEMORY_SUMMARY_MAX_BYTES` (+ `memoryFactId`/`memoryScopePattern` patterns),
  `oneLine`, `truncateBytes`, `lexicalTokens`, `memorySource`, `parseMemorySource`,
  `cleanActorScope`, `isSuperseded`, `supersededByOf`, `deriveRunSummary`. Deps are
  `input` (run-primitives) and `redactSecrets` (../redact.mjs) only.
  `RUN_MEMORY_SUMMARY_MAX_BYTES` is re-exported by `persistent-runs.mjs`.
- **Scheduler helpers** (top-level 170–198): `defaultSchedulerState`, `schedulerConfigOf`,
  `schedulerStateOf`. Collision check first: grep for those three names in
  `src/silka/mission-scheduler-config.mjs` → **no matches** at this head (that module
  owns validation/cron math and is imported one-way). `defaultSchedulerState` has no
  caller in `src/` (grep: definition only); it is preserved verbatim in the new module
  and deliberately not imported back (no unused-import noise). No name collision.
- **Approvals** (closure 387–426, dedented): `approvalView`, `expireApprovalRow`,
  `approvalTargetHash`, `approvalRequestKey`, plus pure neighbors `approvalBlocked`
  and `throwApprovalBlocked`. Deps are `fail`/`input`/`hash` (run-primitives) only;
  `.map(approvalView)` call site is unaffected (extra map args were already ignored).
- **Spend marking** (closure 735–737 + 746–790, dedented; `haltViewOf` between them
  stays): `budgetStateOf(db, run, now)`, `markBudgetPausedInTx(db, run, view, now, append)`,
  `emitBudgetMarking(marking, startedAt, emit)`. Honest parameterization: `now` is the
  factory's injected clock, `append` is the store's journal-append callback, `emit` is
  the telemetry emitter (also handed to `auditSafetyDecision` exactly as before, via the
  same `{ emit, blocked: () => {} }` shape). After parameterization none of the four
  helpers closes over instance state, and the new module imports nothing from the store
  (deps: `../budget.mjs`, `../safety-policy.mjs`, `./run-primitives.mjs`). Call sites:
  `budgetStateOf` ×6, `markBudgetPausedInTx` ×2, `emitBudgetMarking` ×2 pass the store's
  own `now`/`append`/`emit`. One supporting primitive moved with it: `recordOf`
  (top-level 199–201) → `runs/run-primitives.mjs` (it was already a wave-1 primitive
  candidate; `budgetRecordsOf` needs it, and the store's ~70 `recordOf` uses now import
  it). The store's now-unused `deriveSpend`/`evaluateBudget`/`auditSafetyDecision`
  imports were dropped; no other import shapes changed.
- **No back-imports (grep proof over `src/silka/runs/`):** searching for
  `persistent-runs` in the directory returns only two pre-existing *comment* mentions in
  `run-store.mjs:4,109`; searching for an import `from '...persistent-runs...'` returns
  **no matches**. The five new modules contain no `persistent-runs` string at all.
  Import lines of the new modules are only `run-primitives.mjs`, `../redact.mjs`,
  `../mission-scheduler-config.mjs`, `../budget.mjs`, `../safety-policy.mjs`.
- **Verbatim bodies** (normalized line comparison against the pre-edit file, kept in
  temp storage for this session): original lines dedented (closure blocks), `export `
  prefixes stripped on both sides, and the stated parameters reverted on the new side;
  then line-by-line equality. Results: holder-identity **43/43** (+ `PRESENCE_TTL_MS`
  1/1), memory-text **92/92**, scheduler-helpers **29/29**, approvals **40/40**,
  spend-marking **49/49**, recordOf **3/3** — all equal, no other diffs.

### (i.3) Accounting (splitlines via Python `splitlines()`, this worktree)

| File | Before | After | Δ |
|---|---|---|---|
| `src/silka/persistent-runs.mjs` | 3680 | 3437 | **−243** |
| `src/silka/runs/holder-identity.mjs` (new) | — | 51 | +51 |
| `src/silka/runs/memory-text.mjs` (new) | — | 98 | +98 |
| `src/silka/runs/scheduler-helpers.mjs` (new) | — | 36 | +36 |
| `src/silka/runs/approvals.mjs` (new) | — | 45 | +45 |
| `src/silka/runs/spend-marking.mjs` (new) | — | 59 | +59 |
| `src/silka/runs/run-primitives.mjs` (`recordOf`) | 50 | 54 | +4 |
| **Whole `src/`** | **37567** (185 tracked files) | **37617** (190 files on disk) | **+50 net** |

Honest framing (same as wave 1): this is a boundary proof, not a line saving — headers,
import blocks and the re-export list cost more than dedent/blank savings return, and no
comments were deleted to pad the delta (domain comments moved with their code).

Public exports before (8): `APPROVAL_KINDS,DEFAULT_APPROVAL_TTL_MS,PRESENCE_TTL_MS,RUN_MEMORY_SUMMARY_MAX_BYTES,RUN_ROLES,createPersistentRuns,variantBaseKey,variantIdempotencyKey`.
After (8, import smoke of `persistent-runs.mjs`): identical list, verified equal.
Defining module changed for two re-exported consts: `PRESENCE_TTL_MS`
(`persistent-runs.mjs` → `runs/holder-identity.mjs`) and `RUN_MEMORY_SUMMARY_MAX_BYTES`
(→ `runs/memory-text.mjs`); both re-exported with unchanged values. All other public
exports keep their defining module.

### (i.4) Verification (this session, this worktree, uncommitted)

- `node --check` clean on all touched files: `persistent-runs.mjs`, `runs/run-primitives.mjs`,
  `runs/holder-identity.mjs`, `runs/memory-text.mjs`, `runs/scheduler-helpers.mjs`,
  `runs/approvals.mjs`, `runs/spend-marking.mjs` (LF line endings preserved).
- Standalone import smokes: `holder OK PRESENCE_TTL_MS,assertHolder,heldError,holderLive,holderParts,isHolderCaller,storedHolderId`;
  `memory OK RUN_MEMORY_SUMMARY_MAX_BYTES,cleanActorScope,deriveRunSummary,isSuperseded,lexicalTokens,memoryFactId,memoryScopePattern,memorySource,oneLine,parseMemorySource,supersededByOf,truncateBytes`;
  `scheduler OK defaultSchedulerState,schedulerConfigOf,schedulerStateOf`;
  `approvals OK approvalBlocked,approvalRequestKey,approvalTargetHash,approvalView,expireApprovalRow,throwApprovalBlocked`;
  `spend OK budgetRecordsOf,budgetStateOf,emitBudgetMarking,markBudgetPausedInTx`;
  `persistent OK` with the 8-name list above.
- Targeted suites (91 tests): feature-flags + run-invariants + multiplayer + run-memory +
  mission-scheduler + budget + safety-policy + run-tools-contract + opencode-observer
  (upstream visibility) + persistent-runs + a2a-protocol = **91/91 pass**; approvals
  coverage inside that set via safety-policy T2–T6 (approval flow/boundaries/audit/MCP
  wiring), identified by grepping `Approval|consumeApproval|requestApproval` over `test/`.
- `run-store-log` (slow suite, included): **12/12 pass**.
- Full `npm test`: **771 tests · 770 pass · 1 skipped · 0 fail** — exactly the §(h.6)
  base at this head (same single POSIX-symlink skip; no tests added, none edited).
  Note: the kickoff quoted "766 pass" from A4b, but §(h.6) of this report records
  770 pass at the same 771 total, and this run reproduces 770 — the delta is the
  kickoff figure, not the suite (evidence: this run's counts above).
- No failure was attributed to base, so no clean-checkout isolation rerun was needed.

Files changed (uncommitted, this worktree only): `src/silka/persistent-runs.mjs`;
`src/silka/runs/run-primitives.mjs` (+`recordOf`); new `src/silka/runs/holder-identity.mjs`,
`memory-text.mjs`, `scheduler-helpers.mjs`, `approvals.mjs`, `spend-marking.mjs`;
this report append. No new npm dependencies; no test edits; no commits; `main` untouched;
live services and real `~/.config/silka` untouched (all stores temp dirs via test setup).

### (i.5) Remaining-domains queue for wave 3 (what is left in `persistent-runs.mjs`, 3437 lines)

Structure now: top-level helpers/constants (1–124) + factory closure (125–547:
per-instance helpers) + returned store object (548–end, ~50 methods).

- **Pure neighbors not in wave-2 scope, leaf-shaped:** `position` (top-level, pure,
  tiny); `haltViewOf` (closure, pure over `run`); `presenceView` (pure over row);
  `prunePresence` (pure over `db` + `PRESENCE_TTL_MS`, now importable from
  holder-identity); `fields` (top-level generic validator — wave-1 primitive candidate
  that stayed); `sameVariantBudget`/`runRoleRank` consts. Role cluster
  (`grantsOf`/`roleOf`/`assertRole`) is already `db`-parameterized (only needs
  `runRoleRank` + `fail`); `callerOf` needs the instance `actor` as an explicit
  parameter (same pattern as `localNodeId`), `effectiveOf` is pure.
- **Store-core blockers (need the storage/store-core carve-out, not leaf moves):**
  `tx` (delegates to `run-store.mjs` `transact`), `runOf` (`authorize` closure),
  `append` (`actor` + `now` + `randomUUID` journal writer), `once` (`actor`),
  `setupOf`, `queueDotMessage` (`completionTarget` closure), `registerFollowup`
  (`tx` + `emit` + `completionTarget`), variant row helpers over `db` tables.
- **Workspace/callback-bound helpers:** `resolveMemoryWorkspace`/`resolveSelfEditWorkspace`
  (`memoryWorkspaceFor`/`selfEditWorkspaceFor` closures), `effectiveAt`/`writeSurfaceValue`/
  `candidateFor`/`previousAppliedProposalId` (self-edit file surfaces via workspace),
  `loadEvalsHarness` (lazy harness import), per-instance `inflightEvals`/`inflightReevals`
  mutable maps (stateful, cannot leaf-move).
- **Module-level mutable state:** `changeListenersByDirectory` registry (process-local
  per-directory listeners) — extractable only as a stateful module, a design decision,
  not a pure leaf.
- **All returned store methods** (~50: open/setup, inbox/follow, send/decision gate,
  variants, scheduler/budget/halt methods, presence/grants/takeover, sync
  export/import/failover, memory methods, self-edit methods, approval methods,
  evidence, `observe` receipt mint): close over `tx`, `authorize`, `callerOf` gates,
  `assertHolder`/`assertWriter`, `emit`, injected `observe*`/`findRackSession`/
  `resumeWorker` callbacks and workspace resolvers. These stay until a store-core /
  method-group package (with the storage interface) is scoped.
- **Residual note:** `defaultSchedulerState` is exported from `scheduler-helpers.mjs`
  but has no caller in `src/` at this head (pre-existing dead helper, preserved
  verbatim — deleting it would be a behavior-visible export change of the new module,
  out of scope for a behavior-preserving wave).
---

## (j) TRIAGE-A3-SPLIT-WAVE3 — pure neighbors, store-core boundary, scheduler method-domain proof (2026-12-10, branch triage/a-evidence @06d4c1e, uncommitted)

Goal: continue shrinking the monolith by behavior-preserving extraction, now
including the store core boundary. Public behavior identical: no error code,
message, schema or export-shape changes. Head verified before editing:
`06d4c1e` on `triage/a-evidence`, clean tree, `persistent-runs.mjs` = 3437
splitlines at base in this worktree. This section also carries the
JUDGE-A2-FIX errata on the §(e) residuals (see (j.5)).

### (j.1) Deliverable 1 — remaining pure neighbors (section (i) queue, recounted)

| Domain | Verdict | Destination (choice stated) |
|---|---|---|
| `fields`, `position`, `sameVariantBudget`, + supporting `unavailable` | **Extracted** | Extended `src/silka/runs/run-primitives.mjs` — generic validators/primitives already lived there; `sameVariantBudget` sits beside `variantBudgetOf`; `unavailable` moved because the extracted `runOf` needs it (same supporting-primitive pattern as wave-2 `recordOf`) |
| Role cluster: `runRoleRank`, `callerOf`, `effectiveOf`, `grantsOf`, `roleOf`, `assertRole` | **Extracted** | New `src/silka/runs/run-roles.mjs` (separate from holder-identity: roles/grants are the authorization domain, holder is CAS/presence; one domain per file as in waves 1–2). `callerOf(claimed, actor)` takes the session actor explicitly; 22 call sites pass `actor` |
| `presenceView`, `prunePresence` | **Extracted** | Extended `src/silka/runs/holder-identity.mjs` — presence views belong beside the holder/presence domain and need no new import (`PRESENCE_TTL_MS` already there) |
| `haltViewOf` | **Extracted** | New `src/silka/runs/halt-view.mjs` (11 lines; tiny-file precedent is `writer-lineage.mjs` at 31). Halt/resume methods stay in the store this wave; the view moves now so the wave-4 halt factory imports it directly |

Verbatim evidence (normalized line comparison against the pre-edit file at
`06d4c1e`, dedent for former closure blocks, `export ` stripped, stated
parameters reverted on the new side): unavailable 1/1, sameVariantBudget 1/1,
fields 5/5, position 10/10, prunePresence 11/11, presenceView 9/9,
runRoleRank 1/1, callerOf 13/13 (actor parameter reverted),
effectiveOf 1/1, grantsOf 3/3, roleOf 6/6, assertRole 8/8, haltViewOf 8/8 —
all equal, no other diffs. The store's now-unused `roleOf` import was dropped
(its only remaining mentions in `persistent-runs.mjs` are comments); no other
import shapes changed beyond the stated additions/removals in (j.4).

### (j.2) Deliverable 2 — store-core extraction

New `src/silka/runs/store-core.mjs` (133 lines). `createPersistentRuns`
constructs the context **once**, immediately after telemetry resolution and
in the same order as before (see below), and every remaining method consumes
the machinery only as `core.*`:

- Context contract (`createStoreCore({ directory, authorize, actor, now,
  localNodeId, runStore, onChange })` → `core`): `directory` (exactly as
  passed), `authorize`, `actor`, `now`, `localNodeId` (read-only per-instance
  config), and primitives `tx`, `runOf`, `append`, `once`, `subscribe`,
  `runStoreSeq`. The run-store instance stays private inside the module.
- Moved verbatim (former closure blocks, same indentation inside the new
  factory): `tx` 3/3 (delegates to `store.transact(fn)` — lock,
  all-or-nothing and listener-after-commit semantics stay in
  `runs/run-store.mjs` untouched), `runOf` 7/7, `append` 6/6, `once` 13/13.
- Moved as pure module exports (stateless over `db`): `setupOf(db,
  projectSessionId)` 11/11 (signature unchanged, imported by name);
  `queueDotMessage(db, run, eventId, completionTarget)` 8/8 with the
  completion target now explicit (4 call sites pass the store's
  `completionTarget`). These are deliberately **not** ctx methods: no hidden
  state, so no context is needed — the same taxonomy as waves 1–2.
- Change-listener registry moved with its module state
  (`changeListenersByDirectory` Map, `changeListenersFor`,
  `notifyRunsChanged` — private to store-core as they were private to
  persistent-runs). `subscribe(listener)`/`runStoreSeq()` in the store
  object are one-line delegates to the context.
- Construction order preserved exactly: telemetry emitter resolution first
  (throw precedence unchanged), then `onChange` type-check + registration,
  then run-store construction — all inside `createStoreCore` in that order.
  The persistence-backend comment moved with the code.
- Call-site counts in `persistent-runs.mjs` after the move (grep proof):
  `core.tx(` ×70, `core.runOf(` ×43, `core.append(` ×12 plus ×2 as the
  callback value to `markBudgetPausedInTx(db, run, view, now, core.append)`,
  `core.once(` ×8. Reconciled against base counts (`tx` 74 = definition +
  3 scheduler bodies + 70; `runOf` 46 = definition + 2 scheduler bodies + 43;
  `append` 13 = definition + 12 calls; `once` 11 = definition + 8 calls + 2
  comment mentions). The first targeted run caught the two bare-`append`
  callback sites (budget T5 failed: pause marking never ran); fixing them to
  `core.append` restored green — recorded here because it is exactly the
  class of residual the grep audit then re-checked for `tx`/`runOf`/`once`
  values (none remain).
- Deliberately **not** in the context (no god-object): the telemetry emitter
  (`emit`), workspace resolvers, `observe`/`observeOpenCode`/
  `findRackSession`/`resumeWorker` callbacks, `completionTarget` (explicit
  parameter to `queueDotMessage` only), and `defaultRunBudget` stay with
  their owning methods. The later method factories receive `core` explicitly
  plus only the deps their domain lists (see (j.3), (j.7)).

Blocked primitive, left in place with the exact blocker:
`registerFollowup` (base lines 491–520; final `persistent-runs.mjs:333–362`)
stays because a clean store-core home would require the core to import the
role/writer domains and to receive the telemetry emitter — coupling the core
to domains it deliberately excludes. It needs `completionTarget` (outside any
tx), `emit` plus `performance.now()` branching, `core.tx`/`core.runOf`,
`assertRole(db, run, callerOf(undefined, actor), minRole)` and
`assertWriter(run, localNodeId)`. The clean boundary is a followup-domain
factory in wave 4 receiving `(core, { completionTarget, emit })`
explicitly; forcing it into store-core now would fake the boundary. Two
thin wrappers also stay (`projectOfRun`, `authorizeProjectOrNull` — they now
call `core.*`/`authorize` directly), and `variantRowsOf`/`variantSelectionOf`
stay deliberately with the variant method domain for wave 4 (pure over `db`,
not blocked — domain ownership, not tangling).

### (j.3) Deliverable 3 — scheduler method-domain migration proof

New `src/silka/runs/scheduler-methods.mjs` (131 lines):
`createSchedulerMethods(core)` returns `listSchedulerRuns`,
`setSchedulerConfig`, `updateSchedulerState` — verbatim bodies (24/24, 20/20,
55/55 lines modulo `core.tx`/`core.runOf`/`core.authorize`/`core.now()`/
`core.localNodeId`/`callerOf(..., core.actor)`), domain comments moved with
them. `createPersistentRuns` builds the factory once with the same context
object (`const schedulerMethods = createSchedulerMethods(core)` beside the
core construction) and the store object delegates one-line wrappers
(final `persistent-runs.mjs:715,716,966`), preserving signatures and gate
behavior (validation still runs inside the moved bodies). Deps audit: the
three methods need only the context, pure helpers
(`scheduler-helpers`, `run-roles`, `holder-identity`, `writer-lineage`,
`mission-scheduler-config`, `run-primitives`) — no emitter, workspace,
completion target or injected observer — which is why this was the clean
first step. `open()`'s scheduler seed intentionally stays with `open`
(run-creation domain: `once` + `defaultRunBudget`), so the scheduler flag's
write-gate story is unchanged.

### (j.4) Accounting and export identity

Public exports before (8): `APPROVAL_KINDS,DEFAULT_APPROVAL_TTL_MS,PRESENCE_TTL_MS,RUN_MEMORY_SUMMARY_MAX_BYTES,RUN_ROLES,createPersistentRuns,variantBaseKey,variantIdempotencyKey`.
After (8, import smoke of `persistent-runs.mjs`): identical list, verified
equal. No defining module of a public export changed this wave (new modules
export no re-exported public names from `persistent-runs.mjs`).

| File | Before | After | Δ |
|---|---|---|---|
| `src/silka/persistent-runs.mjs` | 3437 | 3161 | **−276** |
| `src/silka/runs/store-core.mjs` (new) | — | 133 | +133 |
| `src/silka/runs/scheduler-methods.mjs` (new) | — | 131 | +131 |
| `src/silka/runs/run-roles.mjs` (new) | — | 46 | +46 |
| `src/silka/runs/halt-view.mjs` (new) | — | 11 | +11 |
| `src/silka/runs/run-primitives.mjs` (fields/position/sameVariantBudget/unavailable) | 54 | 75 | +21 |
| `src/silka/runs/holder-identity.mjs` (presenceView/prunePresence) | 51 | 71 | +20 |
| **Whole `src/`** | **37617** (190 files) | **37703** (194 files) | **+86 net** |

Honest framing (same as waves 1–2): a boundary proof, not a line saving —
the context contract, factory headers and wrapper lines cost more than the
dedent/blank savings return; no comments were deleted to pad the delta
(domain comments moved with their code).

### (j.5) JUDGE-A2-FIX — errata on the §(e) residuals, corrected enumeration, trace test

**Errata.** §(e) lines 448–453 list only `run-snapshots.mjs`, `self-edit.mjs`,
`memory.mjs` and `mission-scheduler-config.mjs` as loading via
`persistent-runs.mjs` while their flags are off. That enumeration was already
stale when written against the post-wave-1/2 tree and is corrected here at
final HEAD `06d4c1e` + this wave (independently confirmed by Judge-A and
Critic-A at `65987d5`, whose list including `runs/run-primitives.mjs` and
`runs/run-store.mjs` is adopted in full below). Root cause of the uncaught
drift, found this wave: the load-trace hook regex
(`/\/src\/silka\/[^/]+\.mjs$/` in `test/flags-trace-hooks.mjs`) matched only
direct children of `src/silka/`, so **no** `runs/*.mjs` module could ever
appear in a trace. §(e)'s second bullet (library-side store methods remain
callable in-process while MCP/CLI exposure is gated) stays accurate and is
not repeated per-row below.

**Corrected complete enumeration.** Every module statically loaded through
`persistent-runs.mjs` (direct imports at final `persistent-runs.mjs:4–43`,
plus transitive loads through them) while the owning flag is off, grouped by
owning flag. Top-level audit method: col-0 statements per module (only
imports, const/function definitions and the noted inert assignments exist);
`setTimeout`/`setInterval`/`watch`/server/fs-write tokens occur in none of
the leaves at top level (in `run-store`, `self-edit`, `memory`, `telemetry`
they occur only inside function bodies).

| Module (via) | Owning flag/domain | Top-level audit / load-only evidence | Guard while off (file:line at final HEAD) |
|---|---|---|---|
| `runs/sync-validation.mjs` (direct `:27`) | `SILKA_RUN_SYNC` | Pure validators; col-0 = arrow consts only (`:22–25`). Imports run-primitives, run-snapshots, opencode-observer, mission-scheduler-config, budget (`:5–12`) | `validateSyncPacket` reachable only via store `importSyncPacket` (`persistent-runs.mjs:1528`); `syncConflict`/`syncFollowupClass` only inside importSyncPacket/failoverSync (`:1524–1886`). MCP schemas/actions bound only `features.sync` (`run-connector.mjs:347,510`); CLI verbs refuse pre-import (`cli.mjs`, §(e)) |
| `runs/writer-lineage.mjs` (direct `:26`) | `SILKA_RUN_SYNC` | 31 lines, functions only, imports `integer` only | No-op without node id: `assertWriter` returns when `!localNodeId` (`writer-lineage.mjs:20–21`), `seedWriter` writes nothing (`:29–31`). Connector passes `nodeId` only when sync on (`run-connector.mjs:75,108`); off ⇒ `localNodeId = null` (`persistent-runs.mjs:87`) |
| `runs/run-primitives.mjs` (direct `:21–25`) | Shared infra (holds sync node patterns `:21–22`) | Regex/frozen-array consts + pure functions only; `createHash` used only when `hash()` is called | No behavior of its own to gate; consumers are the rows above/below |
| `runs/run-store.mjs` (transitive via `store-core.mjs:38`; direct at `65987d5`) | Store infra (`SILKA_RUN_STORE`) | Col-0 consts/functions (`:97–106` ff.); fs only inside transact/commit/load bodies; no timers/watchers/writes at import | Backend selected per construction (`resolveRunStoreSpec`); mkdir happens inside `transact`/`load`, never at import. Construction allocates spec (+ empty log cache) only |
| `run-snapshots.mjs` (direct `:8`; also via sync-validation `:9`) | `SILKA_RUN_SNAPSHOTS` | Col-0 = local `fail`/`input`/`hash` arrows + one pattern (`:36–39`) | Connector filter/actions `:307,584`; canonical projection's store-side uses are fork/snapshot methods and sync export (library-side residual) |
| `self-edit.mjs` (direct `:16–20`) | `SILKA_RUN_SELFEDIT` | Col-0 consts/patterns/frozen kinds (`:31–43`); fs only in write-path bodies (also pulls `routing.mjs`, `tasks/recipe.mjs` `:28–29`, same audit class) | Connector filter/actions/workspace `:308,472,135`; `runSelfEvals` slot unwired while off (§(b) row 15) |
| `memory.mjs` (direct `:9`) | `SILKA_RUN_MEMORY` | Col-0 consts/arrays (`:12–17`); fs/lock only in bodies | Connector filter/actions/workspace `:305,435,129` |
| `runs/memory-text.mjs` (direct `:36–39`) | `SILKA_RUN_MEMORY` | Pure text helpers; col-0 = cap const + 2 patterns (`:20–22`) | Same memory gates; store memory methods are the §(e) library-side residual |
| `mission-scheduler-config.mjs` (direct `:4`; also via sync-validation, scheduler-helpers, scheduler-methods) | `SILKA_RUN_SCHEDULER` | Pure validation/cron math; col-0 consts (`:9–64`) | Connector write-filter/seeding `:306,316,447`; CLI loop refusal pre-import (§(e) deviation 4) |
| `runs/scheduler-helpers.mjs` (transitive via `scheduler-methods.mjs:13`) | `SILKA_RUN_SCHEDULER` | Pure projections; col-0 = one arrow const (`:16`) | Same scheduler gates |
| `runs/scheduler-methods.mjs` (direct `:35`; new this wave) | `SILKA_RUN_SCHEDULER` | Factory function only at import; per-instance allocation at store construction = one 3-method object (this wave's proof pattern) | `setSchedulerConfig`/`updateSchedulerState` MCP-unbound while off (`run-connector.mjs:306,447`); `listSchedulerRuns` retained by design (§(e) deviation 3, read-only) |
| `runs/holder-identity.mjs` (direct `:28–31`) | Multiplayer — ungated (no A2 flag) | No imports; col-0 = `PRESENCE_TTL_MS` + functions | Loads by design with the store; presence/holder methods are ungated store API |
| `runs/run-roles.mjs` (direct `:32`; new) | Multiplayer — ungated | Col-0 = rank const + pure functions | Same as above |
| `runs/halt-view.mjs` (direct `:33`; new) | Rack halt — ungated | Single pure function; no imports, no col-0 state | Halt methods ungated store API |
| `runs/store-core.mjs` (direct `:34`; new) | Store infra — ungated | Col-0 = one empty `Map` (`:41`, inert until an instance subscribes) + functions/factory; no timers/writes at import | Subscriptions exist only via per-instance `onChange`/`subscribe` (ungated store API) |
| `runs/approvals.mjs` (direct `:40–42`) | Approvals/safety — ungated (§(e) deviation 8: no safety flag) | Pure helpers; col-0 = one arrow const (`:36`) | Approval methods always exposed by design |
| `runs/spend-marking.mjs` (direct `:43`) | Budget — ungated | Functions only; imports budget/safety-policy/run-primitives | Budget methods ungated by design |
| `budget.mjs` (direct `:11–14`) | Budget — ungated | Col-0 frozen consts + arrows (`:21–55`); also statically loaded at delegation-mcp boot via `delegation.mjs` (§(b)) | Allocates/writes nothing at load |
| `safety-policy.mjs` (direct `:15`) | Safety — ungated (deviation 8) | Col-0 frozen consts + one `path.resolve` const (`:25–33`) | Static boot load unchanged (§(b)) |

Ungated utilities also statically loaded via the store, same audit class
(pure definitions, no top-level allocation beyond inert consts):
`opencode-observer.mjs` (`:5`; col-0 arrows + one `Map` const `:7–8`),
`telemetry.mjs` (`:7`; frozen noop sink + inert `noopEmit` flag assignments
`:161–163`, sink I/O only when a telemetry file is configured),
`redact.mjs` (`:6`; 9-line pure module), `task-envelope.mjs` (`:10`; one
string const). `persistent-runs.mjs` itself at load: one `Set` const,
frozen `APPROVAL_KINDS`, arrow definitions — no timer, subscription or write
until `createPersistentRuns` is called, and construction itself writes
nothing (first tx/load creates the directory).

**Trace test fix (authorized test exception, this item only).**
`test/flags-trace-hooks.mjs`: regex widened to
`/src/silka/(?:[^/]+\/)?[^/]+\.mjs$/` so `runs/` modules are traceable at
all. `test/feature-flags.test.mjs` (off-trace test): the absent list is now a
named `absentWhileOff` const; the residuals list is extended by name to all
18 asserted loads — the §(e) four plus `run-primitives`, `writer-lineage`,
`sync-validation`, `holder-identity`, `memory-text`, `scheduler-helpers`,
`approvals`, `spend-marking`, `run-roles`, `halt-view`, `store-core`,
`run-store`, `scheduler-methods` — and a disjointness assertion proves no
residual sits in the absent list. Future drift fails loudly in both
directions: a residual whose static import is dropped fails the presence
assert, and a name added to both lists fails disjointness. No new `test()`
was added and no expectation was weakened (assertions only added inside the
existing trace test), so the suite count is unchanged: **771 total** (see
(j.6)) — the delta attributable to JUDGE-A2-FIX is zero tests, +assertions.

### (j.6) Verification (this session, this worktree, uncommitted)

- `node --check` clean on all touched files: `persistent-runs.mjs`,
  `runs/run-primitives.mjs`, `runs/holder-identity.mjs`, `runs/run-roles.mjs`,
  `runs/halt-view.mjs`, `runs/store-core.mjs`, `runs/scheduler-methods.mjs`,
  `test/feature-flags.test.mjs`, `test/flags-trace-hooks.mjs`.
- Standalone import smokes: `store-core OK createStoreCore,queueDotMessage,setupOf`;
  `run-roles OK assertRole,callerOf,effectiveOf,grantsOf,roleOf,runRoleRank`;
  `halt-view OK haltViewOf`; `scheduler-methods OK createSchedulerMethods`;
  `primitives OK` (21 names incl. fields/position/sameVariantBudget/unavailable);
  `holder OK` (9 names incl. presenceView/prunePresence);
  `persistent OK` with the 8-name list in (j.4).
- No back-imports: grep for `persistent-runs` over `src/silka/runs/` returns
  only the two pre-existing comment mentions in `run-store.mjs:4,109`; no
  import of the store module exists under `runs/`.
- Targeted suites (96 tests): feature-flags + run-invariants + multiplayer +
  run-memory + mission-scheduler + run-tools-contract + opencode-observer
  (upstream visibility) + persistent-runs + budget + safety-policy +
  a2a-protocol + swarm-variants = **96/96 pass** (first run of this set
  caught the two bare-`append` callback sites in (j.2); after the fix,
  96/96). Feature-flags alone after the JUDGE-A2-FIX trace extension:
  **15/15 pass**.
- `run-store-log` (slow suite, included once): **12/12 pass**.
- Full `npm test` (bounded shell timeout 900 s, output to file):
  **771 tests · 770 pass · 1 skipped · 0 fail** (duration 238383 ms) —
  exactly the §(i.4) base at this head (same single POSIX-symlink skip).
  JUDGE-A2-FIX adds assertions inside the existing off-trace test and no new
  `test()`, so the count delta attributable to this wave is zero.
- Adjacency rerun after the wedge incident below (bounded): wake +
  mission-supervisor + run-invariants + feature-flags = **37/37 pass**.
- Wedge incident (integrator-escalated, evidence-first): the first full-suite
  run wedged on `event-driven-wake.test.mjs` only — worker PID 43340
  (child of suite parent 41120, `--test-timeout=0`) accumulated 14954 s CPU
  at +10.0 s CPU per 10 s wall (my sample: 14996.98 → 15007.01) with an 11 MB
  working set. After recording command lines/CPU samples, PID 43340 was
  terminated (only that PID; hub PID 4228 untouched) and parent 41120
  drained/exited; its buffered spec output was lost with the pipeline
  (0-byte capture), so that run's wake disposition is recorded as
  killed-while-spinning. Diagnosis: the file passes isolated on this tree
  (10/10), passes isolated on pristine `06d4c1e` (10/10), passes under
  4-core artificial saturation (10/10), and **both** full suites pass
  end-to-end in bounded reruns (pristine 771/770/1skip in 249213 ms;
  wave-3 771/770/1skip above, wake T1/T2/T3/T6 green inside it). Code audit
  of the moved paths found no cycle: listener firing remains synchronous
  post-commit via the untouched run-store `onCommit`, `watch-wake`/
  `run-followup`/supervisor loops are untouched by this wave and clear
  pending before each pass, and the file lock's waits are bounded
  (`lock.mjs` Atomics.wait with a 20 s acquire timeout). No root cause in
  the proven code was found and the spin did not reproduce on either tree
  under full-suite or saturated-load conditions, so no fix or regression
  test was added for an unproven mechanism; the incident is recorded here
  as an intermittent, load-context wedge of the pre-existing wake harness
  (manual-timer loops in `event-driven-wake.test.mjs` are the only unbounded
  synchronous loop in the exercised graph, and every pass in these tests is
  read-only over the store), requiring external machine load from parallel
  sessions to trigger. If it recurs, the worker needs a CPU-profile/stack
  capture at wedge time (the `--inspect-port` flag present does not bind an
  inspector, verified by connection refusal) before any fix can be targeted.

### (j.7) Wave-4 queue — what remains in `persistent-runs.mjs` (3161 lines)

Structure now: top-level helpers/constants (1–81) + factory (core/scheduler
construction at `:97–103`, remaining helpers `:113–374`) + returned store
object (`:385–3161`; 56 method definitions remain, plus the 2 core delegates
and 3 scheduler wrappers). Recommended factory order, each receiving `core`
explicitly plus only its listed deps (the (j.3) pattern):

- **Setup/open/followup reservations** — `setup`/`findSetup` (`:394–421`,
  deps `{completionTarget}` only), `registerFollowup` (`:333–362`, deps
  `{completionTarget, emit}` — the (j.2) blocker), `reserveDelegation`/
  `reserveSendTurn`/`follow` (`:422–443,656–664`, need registerFollowup),
  `open` (`:690–714`, dep `{defaultRunBudget}`). Unblocks: followup factory.
- **Variants** — `variantRowsOf`/`variantSelectionOf` (`:367–374`, pure,
  left with this domain) + `spawnVariants`/`listVariants`/
  `markVariantExhausted`/`assertVariantSendable`/`selectVariant`
  (`:444–655`, deps `{registerFollowup}`). Unblocks after followup factory.
- **Budget/halt/cache cluster** — `budgetState`/`setBudget`/
  `markBudgetPaused`/`haltState`/`setHalted`/`assertBudgetSpendable`/
  `lookupSemanticCache`/`storeSemanticCache` (`:723–964`, deps `{emit}`;
  halt view already extracted). Self-contained after core.
- **Presence/grants/takeover** — `heartbeatPresence`/`listPresence`/
  `grantRun`/`revokeGrant`/`listGrants`/`takeoverRun` (`:975–1250`, deps
  `{emit}` for expiry/transition events; roles/holder already extracted).
- **Inbox/snapshot/fork/writer** — `inbox`/`runSnapshot`/`forkRun`/
  `writerState` (`:1251–1441`, deps `{}` + core; fork uses `once`).
- **Sync export/import/failover** — `syncPacketState`/`importSyncPacket`/
  `failoverSync` (`:1442–1886`, deps `{emit}`; largest single block,
  validation already extracted).
- **Send/decision/reply** — `send`/`acceptDecision`/`replyWorker`
  (`:1887–2051`, deps `{emit, resumeWorker}`; keep-four path, move with care).
- **Memory methods** — helpers `resolveMemoryWorkspace` (`:113–120`, dep
  `{memoryWorkspaceFor}`) + `writeMemory`/`searchMemory`/`getMemory`/
  `supersedeMemory`/`summarizeRun`/`memoryState` (`:2052–2420`).
- **Self-edit** — helpers `:153–331` incl. lazy `loadEvalsHarness` and the
  stateful `inflightEvals`/`inflightReevals` maps (`:151–152`, which a
  per-instance factory owns exactly as the closure does today; deps
  `{resolveSelfEditWorkspace, runSelfEvals, emit}`) + methods `:2421–2819`.
- **Approvals/evidence** — `requestApproval`/`decideApproval`/
  `listApprovals`/`consumeApproval` (`:2820–3021`, deps `{emit}`),
  `evidence` (`:3022–3046`, deps `{}`).
- **Observe** — `observe` (`:3047–3161`, deps `{observe, observeOpenCode,
  emit}`; carries the top-level `terminal` set `:48` and `sleepMs` `:49`
  with it — `sleepMs` is also used by the self-edit poll, so it moves to
  run-primitives or stays shared until then). Last, deepest closure
  (injected observers + receipt minting).
- Residual state note: `changeListenersByDirectory` now lives in
  `store-core.mjs` as designed module state; no module-level mutable state
  remains in `persistent-runs.mjs`.

Files changed (uncommitted, this worktree only): `src/silka/persistent-runs.mjs`;
`src/silka/runs/run-primitives.mjs`, `src/silka/runs/holder-identity.mjs`
(extended); new `src/silka/runs/run-roles.mjs`, `halt-view.mjs`,
`store-core.mjs`, `scheduler-methods.mjs`; JUDGE-A2-FIX test exception:
`test/feature-flags.test.mjs` + `test/flags-trace-hooks.mjs`; this report
append. No new npm dependencies; no commits; `main` untouched; live services
and real `~/.config/silka` untouched.

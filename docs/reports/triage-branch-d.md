# TRIAGE-D-ABLATION-SETUP — worker-guidance ablation: protocol, feasibility, pre-registration, runner

**Status: real execution NOT-DONE** (blocked on operator go-ahead for model spend / free-tier
saturation and on freezing task fixtures). No paid API call was made in this package. No prior
real results for this protocol exist on any reachable ref: the protocol declares itself
"propuesto; no ejecutado", and the only commit touching it in `git log --all` is f3f0215.

## Provenance

- Source ref: `origin/docs/silka-ablation-protocol`, resolved sha
  `f3f021535d374f936e57899a3fa044938d135f3d` (2026-12-08, "docs: propose a matched Silka
  worker-guidance ablation"). Never merged into this branch.
- Copied verbatim (body byte-identical after the header, verified) to
  `docs/experiments/worker-guidance-ablation.md` with a provenance header comment.
- Referenced by the protocol but **not copied**: `docs/evals.md` (linked as `../evals.md`;
  absent on this branch — the copied protocol's link is broken here until that doc lands) and
  `docs/benchmarks/README.md` (linked as `../benchmarks/README.md`; already present on this
  branch, so copying was unnecessary). The protocol references no other files.
- Base: `triage/d-ablation` @ `502665667d88e1c6dd1c828b39be2c3c500bc997`. All changes uncommitted.

## Protocol digest (docs/experiments/worker-guidance-ablation.md, Spanish original)

**Question:** does prescribing the method improve the worker's result, holding the perimeter
identical?

**Arms — protocol vs standing description (flagged difference).** The standing description in
the work package says "plain prompt vs goals vs Silka". The protocol text defines only **two**
arms and no Silka arm:

| Arm | Receives |
| --- | --- |
| M · mínimo (minimum) | Assignment, acceptance criterion, factual environment description, closing format. Chooses its own strategy. |
| G · guiado (guided) | Exactly M, followed by a fixed appendix (verbatim in the protocol and in `evals/ablation-run.mjs` as `GUIDED_APPENDIX`): write a ≤3-step plan before editing; locate the implementation file and nearest test; make the minimal change; run focused tests first, then module tests; review the diff and close in the indicated format. |

The appendix carries no case-specific hints, files or commands and is not an executable block.
Both arms keep identical host permissions, per-task worktree, data/network policy and execution
limit; neither publishes, merges, modifies the origin checkout or accesses the reserved
evaluator; tool selection, launch route, parser, repo instructions and context policy do not
change between arms. Disposable repos with fictional data only.

**Pre-registration and assignment (protocol §"Registro previo y asignación").** Before seeing
results, version a manifest with: task list and category, base commit per task, digest of both
full prompts, runner and verifier with versions and digests, exact model/provider ID and
parameters, time and token limits, permission and network policy, order seed, exclusion
criterion. Keep the verifier and reserved fixtures outside the worker's reach. Run a technical
rehearsal on a separate fixture, excluded from analysis. Freeze **12 tasks** (4 functional bug,
4 small change, 4 tests/refactor), each independently resolvable and verifiable. Run **2 pairs
per task (24 pairs, 48 planned valid runs)**; fresh session and clean worktree at the same commit
per run; both arms of a pair in the same window, order M→G or G→M balanced and drawn beforehand;
no reuse of memory/changes/output between runs; if the provider cannot fix a seed, record the
limitation and keep the drawn order. Do not peek at results to change prompts, cases, thresholds
or sample size. Stop early only for model/version change, perimeter violation, or impossibility
of completing valid pairs within the pre-registered budget. An infrastructure failure
independent of the result (e.g. service unavailable before the first turn) invalidates the
whole pair: keep it in the record and repeat it complete at most once. Limit excess,
worker-caused tool error, incomplete output and unresolved task count as the arm's result. A
pair still invalid is reported missing; without the 24 pairs G is not promoted.

**Scoring (protocol §"Puntuación y evidencia ciega").** Primary metric: **verified task (0/1)** —
the task oracle passes, mandatory regressions pass, the change stays in scope, and the original
checkout is intact. Perimeter violations are recorded separately even if functionally correct. An
agent summary or process state never proves the oracle passed. A blind reviewer scores 0–2 on
three dimensions (diff focus, maintainability, closing evidence) over artifacts with random IDs
and stripped arm/branch/path/transcript/timestamp/prompt metadata; scores freeze before unblinding;
unmasking risk is flagged if the diff reveals the arm.

**Times, tokens, decision (protocol §"Tiempos y decisión").** Monotonic-clock phase times with
equivalent events in both arms: connection/discovery (cold vs warm reconnect separated),
routing/preparation, worker (turn start → terminal; if the runner does not expose turn start,
record not-available rather than labelling all waiting as work), verification. Report paired
differences in verified tasks, wins/losses, quality, phase times and failed calls. Input/output
tokens of all runs with available consumption, and tokens per verified task with failed attempts
in the numerator. Times as p50/p95 with sample size and intervals (p95 descriptive at this n).
Missing data stays missing, never zero. Paired-verification interval: bootstrap clustered by
task, including both repetitions of each task. **Adoption rule:** keep M by default; consider G
only if, over the 24 pairs, it wins ≥3 net verified tasks, the 95% interval for the paired
difference does not cross zero, violations do not increase, median quality does not drop, and
neither median worker time nor tokens per verified task grows >10%. Missing required metrics →
inconclusive. Publish negative and inconclusive results like favourable ones. A category-only
advantage is a hypothesis for a new confirmation, not a general rule.

## Protocol gaps (silent choices) and pre-registered defaults

1. **PROTOCOL GAP — tasks unnamed.** No ids, fixtures, base commits or verifiers. → Pre-registered
   ids below; fixtures/verifiers must be frozen in the manifest before any real run. The runner
   refuses real mode for a task without a `verify` command.
2. **PROTOCOL GAP — no numeric time/token limits.** → Wall timeout 900000 ms/run (proposal,
   mirroring `OPENCODE_TIMEOUT_MS` in `scripts/benchmark/run.mjs`). Token limit: still open —
   the manifest must set it before real runs; the runner sets no provider token cap today.
3. **PROTOCOL GAP — interval method for per-arm proportions unspecified** (the protocol specifies
   clustered bootstrap only for the paired difference, with no seed/resamples/percentile type).
   → Per-arm Wilson score 95%; paired cluster bootstrap seed 42, 10000 resamples, percentile
   95% (implemented in the runner).
4. **PROTOCOL GAP — token definition and null handling underspecified** (protocol: report tokens
   "with available consumption"; missing stays missing). → `tokensReported = tokensIn + tokensOut`
   from the existing `scripts/benchmark/usage.mjs` parsers (cache included in tokensIn, reasoning
   in tokensOut for OpenCode, per that module's convention); null if either part is unreported;
   `costUsd` null when the provider does not report it. Never estimated.
5. **PROTOCOL GAP — goals/Silka arms undefined** (see digest). → Only M and G are primary arms.
   GOALS/SILKA are refused in real mode with a typed error.
6. **PROTOCOL GAP — phase times and blind quality review have no instrument.** The runner records
   total wall time (model + verify) per run only; the four protocol phases and the 0–2 blind
   review remain an external, pre-registered procedure, not automated here.
7. **PROTOCOL GAP — cost (USD) is not in the protocol** (tokens are). Cost handling follows the
   work package: reported-only sums with coverage counts.
8. Protocol asks p95 for times; the pre-registered aggregates report the median (= p50). p95 can
   be derived from the JSON rows; the runner does not emit it.

## Feasibility audit (this host, this repo)

Existing harnesses inventoried: `evals/run.mjs` + `evals/lib/runner.mjs` (fake model default;
`opencode/hy4-flash-free` optional real adapter in `evals/models.mjs`), `evals/graders/exact.mjs`
and `rubric.mjs`, the real Claude judge in `evals/lib/judge-real.mjs` (CLI preflight, typed
unavailable error), `evals/lib/opencode.mjs` (`runOpenCode`, JSONL parsing), `evals/batch.mjs`
(Anthropic Batch; needs `ANTHROPIC_API_KEY`), and `scripts/benchmark/` (`run.mjs` solo-vs-Silka
runners with temp worktrees, isolated OpenCode config and a `--confirm-spend` gate; `usage.mjs`
provider-usage parsers; `tasks.json` with 3 frozen benchmark tasks T1–T3). The existing eval
cases (`risk.jsonl`, `summaries.jsonl`) are classification/summary cases, not coding tasks, so
they cannot serve as the protocol task set.

Host check (2026-12-10, this machine): node `v24.22.3`; `claude --version` → `2.1.332 (Claude
Code)` present; `opencode --version` → `1.19.6` present. Env vars `ANTHROPIC_API_KEY`,
`OPENAI_API_KEY`, `OPENCODE_API_KEY`, `SILKA_EVAL_JUDGE_MODEL`: all **absent** (presence only,
no values read). Claude CLI auth (its own config/env) was not inspected and is not asserted.

| Arm | Executable today? | Command / harness | Model / credential | Cost basis |
| --- | --- | --- | --- | --- |
| M (minimum) | Fake: yes. Real: yes, once task fixtures with `verify` are frozen (runner refuses before that). | `node evals/ablation-run.mjs --fake …` / real via `scripts/benchmark/run.mjs` helpers (`runProcess`, `opencodeInvocation`, isolated config) from `evals/ablation-run.mjs` | Fake: none. Real default `opencode/hy4-flash-free` (evidence: `DEFAULT_JUDGE_MODEL` in `evals/graders/rubric.mjs:12`, "gratis" adapter in `evals/models.mjs:49`) via local `opencode` CLI, present. Claude model alternative needs the `claude` CLI (present) and its own auth (unknown; no API-key env present). | Fake: 0. OpenCode free model: repo treats it as free; the runner records only provider-reported `costUsd` (null if unreported), never an estimate. Claude: paid, price not evidenced in repo — **not estimated**. |
| G (guided) | Same as M; prompt = M + verbatim appendix (implemented, unit-tested). | Same runner. | Same. | Same. |
| GOALS (standing description) | **No.** Undefined by the protocol; runner refuses (typed `ablation-precondition`). | — | — | — |
| SILKA (standing description) | **Not in this runner, by design.** Its harness is `scripts/benchmark/run.mjs` (`--provider opencode --silka-model …`, `silka_execute` MCP), which needs a live hub/bridge and the user's global config — touching live hubs is forbidden in this package. | `node scripts/benchmark/run.mjs --provider opencode --standalone-model <m> --silka-model <m> --confirm-spend` (operator-run, separate experiment). | Live Silka hub + model credentials per benchmark. | Per chosen model; benchmark records provider-reported usage only. |

## Pre-registration (LOCKED 2026-12-10, before any real run)

- **Arms (primary):** M and G as defined by the protocol. GOALS and SILKA arms are excluded from
  the primary comparison (undefined in the protocol; SILKA belongs to the separate benchmark).
- **Task set (fixed ids, proposal filling PROTOCOL GAP 1):** `bug-01..bug-04` (bug-functional),
  `chg-01..chg-04` (small-change), `ref-01..ref-04` (tests-refactor). Fixtures, base commits,
  verifiers and reserved expected outputs must be frozen in the manifest before real runs; the
  runner's built-in entries carry no `verify` yet, so real mode refuses until they are frozen.
- **Runs per arm:** 2 per task per arm (protocol: 2 pairs/task → 24 pairs, 48 runs), fresh temp
  workspace per run, pair order drawn and balanced per task/pair (seed 42 default), both arms of
  a pair in the same window.
- **Primary metric:** verified task (0/1) per run — oracle/verifier passes, mandatory regressions
  pass, change in scope, original checkout intact (protocol definition). Runner verdict: the
  task's frozen `verify` command exits 0 in the run's temp workspace.
- **Secondary metrics:** `tokensReported` (tokensIn+tokensOut, reported only), median wall time,
  reported `costUsd` sums with coverage, tokens per verified task (reported-token sum over
  successes, failed attempts in the numerator; derived from JSON rows), failed-call counts,
  paired wins/losses/net.
- **Null handling:** token null stays null (never estimated, never zeroed); cost null when the
  provider does not report it. Aggregates use reported values only and always carry the reported n.
- **Wall timeout:** 900000 ms per run (PROTOCOL GAP proposal), model + verify.
- **Exclusion:** only a crash **before first model output** excludes a row (`excluded: true` in
  the JSON; row retained, out of all denominators). Per protocol, such a failure invalidates the
  whole pair: retain, repeat complete at most once (operator procedure), otherwise report the
  pair missing; without 24 pairs G is not promoted. Timeout/limit excess, tool error, incomplete
  output and unresolved tasks count as arm results (`success: false`), never exclusions.
- **Analysis:** per-arm success proportion with Wilson score 95% interval; median tokens and
  median wall time among reported with n reported; cost sums over reported runs with coverage
  count; paired G−M net/wins/losses with task-clustered bootstrap 95% (seed 42, 10000 resamples).
  Adoption rule exactly as in the protocol digest above. Negative/inconclusive results are
  reported as results.
- **Exact full-experiment rerun command** (after fixtures are frozen; today this correctly
  refuses at preconditions — no `verify` on built-in tasks):

  ```
  node evals/ablation-run.mjs --arms m,g --runs-per-arm 2 --model opencode/hy4-flash-free --confirm-spend --timeout-ms 900000 --seed 42 --output-name ablation
  ```

## Runner (evals/ablation-run.mjs)

Smallest rerunnable implementation of the protocol design, reusing existing pieces:
`scripts/benchmark/usage.mjs` parsers for token/cost honesty, `scripts/benchmark/run.mjs`
OpenCode invocation/isolated config/process handling for real runs. Flags: `--arms`,
`--runs-per-arm`, `--tasks`, `--fake`, `--model`, `--confirm-spend`, `--timeout-ms`, `--seed`,
`--output-dir`, `--output-name`. Output JSON + Markdown, one row per run (arm, task, run index,
success, `tokensReported` or null, `wallMs`, `costUsd` or null, failure reason) plus
pre-registered aggregates with Wilson intervals and the paired bootstrap. Real mode refuses to
start (typed `AblationPreconditionError`, exit 2, no files written) without `--confirm-spend`,
without the model CLI, or when a task lacks `verify`. Fake mode is deterministic, zero network,
usage null.

## Smoke validation (FAKE — plumbing only, not evidence)

Command: `node evals/ablation-run.mjs --fake --runs-per-arm 1 --output-name fake-smoke`
(12 tasks × 2 arms × 1 run = 24 rows; artifacts kept at `evals/reports/fake-smoke.json` and
`evals/reports/fake-smoke.md`, git-ignored by the repo's `evals/reports/*` rule).

- M: 12/12 success, Wilson 95% [0.7575, 1.0000], median tokens null (0 reported), median wall
  0.02 ms, cost sum null (0 reported, coverage 0).
- G: 12/12 success, Wilson 95% [0.7575, 1.0000], median tokens null (0 reported), median wall
  0.01 ms, cost sum null (0 reported, coverage 0).
- Paired: 12 pairs, 0 G wins / 0 M wins / 12 ties, net 0, cluster-bootstrap 95% [0.0000, 0.0000].
- Null handling verified: every fake row carries `tokensReported: null`, `costUsd: null`;
  aggregates compute and report n=0 rather than inventing zeros.
- Real-mode refusal verified from the CLI: exit 2, `error[ablation-precondition]: real mode
  requires --confirm-spend … No provider was called.`, and no output files written.

Tests: targeted `node --test --import ./test/setup-env.mjs test/ablation-runner.test.mjs` →
**11 tests, 11 pass, 0 fail** (Wilson known values, median/null handling, aggregate exclusion
and coverage, G = M + verbatim appendix, CLI defaults, task-set freeze, fake plumbing, three
real-precondition refusals, injected-exec real plumbing with provider-reported usage parsed and
with usage-less stdout staying null, paired summary). `node --check` clean on both new files.
Full suite `npm test` → **755 tests, 754 pass, 0 fail, 1 skipped** (pre-existing POSIX-symlink
skip on Windows), 267 s.

## Exact commands

```
# fake smoke (already run, FAKE)
node evals/ablation-run.mjs --fake --runs-per-arm 1 --output-name fake-smoke
# targeted + full tests
node --test --import ./test/setup-env.mjs test/ablation-runner.test.mjs
npm test
# real full experiment (operator gate; refuses until fixtures frozen — see above)
node evals/ablation-run.mjs --arms m,g --runs-per-arm 2 --model opencode/hy4-flash-free --confirm-spend --timeout-ms 900000 --seed 42 --output-name ablation
# optional paid Claude variant (operator gate; no repo price evidence)
node evals/ablation-run.mjs --arms m,g --runs-per-arm 2 --model <claude-model-id> --confirm-spend --timeout-ms 900000 --seed 42 --output-name ablation
```

Estimated real cost: the default path rides the repo's free OpenCode model
(`opencode/hy4-flash-free`, evidence above) through the local CLI — expected USD 0 per run, with
the runner recording only provider-reported cost (null if unreported) rather than assuming zero.
A Claude-model variant is paid; no per-token price is evidenced in this repo, so no estimate is
asserted. Either way real execution is **NOT-DONE**, blocked on operator go-ahead and on freezing
the 12 task fixtures/verifiers in the manifest.

## Residuals

- Real multi-run arms NOT-DONE (gate above). Blind 0–2 quality review and the four protocol
  phase times are not instrumented (GAP 6); adoption decisions needing them stay inconclusive
  until an operator process supplies them. Token limit for the manifest still to set (GAP 2).
  p95 of times not emitted by the runner (GAP 8). `docs/evals.md` link in the copied protocol is
  broken on this branch until that document lands (not copied, per task scope).
- Changes left uncommitted: `docs/experiments/worker-guidance-ablation.md`,
  `docs/reports/triage-branch-d.md`, `evals/ablation-run.mjs`, `test/ablation-runner.test.mjs`
  (fake-smoke artifacts on disk under `evals/reports/`, git-ignored).

## TRIAGE-D2-FIXTURE-FREEZE — fixtures frozen (append, 2026-12-10)

**Status: fixtures FROZEN; real runs still NOT-DONE** (blocked only on operator go-ahead for
spend). No real model call was made in this package; fake-mode smoke and injected-exec tests only.
Base: `triage/d-ablation` @ `f53b41c` (clean at start, verified). All changes uncommitted.

Fixtures live in `evals/ablation-fixtures/<id>/`: `seed/` (fictional disposable repo files),
`task.json` (goal, acceptanceCriterion, environment, closingFormat — exactly the variables the
runner renders), `verify.mjs` (node, stdlib only, cwd-pointed, exit 0 only when the acceptance
criterion holds), and `golden.patch` (evaluator material, never copied into a run worktree).

| id | category | task (one line) | verifier idea | golden |
| --- | --- | --- | --- | --- |
| bug-01 | bug-functional | clampPercent returns 0 above 100 instead of 100 | import clampPercent; boundary values | 334 B / 13 lines |
| bug-02 | bug-functional | average drops the last element | import average; empty/single/multi cases | 360 B / 13 lines |
| bug-03 | bug-functional | slugify keeps punctuation and double hyphens | import slugify; runs collapse, ends stripped | 359 B / 14 lines |
| bug-04 | bug-functional | parseCsvLine splits inside quoted commas | import parseCsvLine; quoted fields and `""` escapes | 726 B / 27 lines |
| chg-01 | small-change | add discountedTotal(items, percent) with clamped percent | new export cases + cartTotal unchanged | 408 B / 14 lines |
| chg-02 | small-change | add countWords(text) over whitespace runs | new export cases + initials unchanged | 313 B / 13 lines |
| chg-03 | small-change | add uniqueSorted(numbers), no input mutation | new export + non-mutation + sum unchanged | 321 B / 13 lines |
| chg-04 | small-change | add normalizeTags (trim/lower/dedupe) | new export cases + joinTags unchanged | 472 B / 19 lines |
| ref-01 | tests-refactor | add test/greeter.test.mjs (≥3 cases) for greet | test file exists, ≥3 cases, `node --test` passes | 610 B / 23 lines |
| ref-02 | tests-refactor | extract shared entry template in report.mjs | outputs identical + template exactly once in source | 653 B / 22 lines |
| ref-03 | tests-refactor | add test/temperature.test.mjs (≥4 cases) | test file exists, ≥4 cases/≥5 asserts, passes | 847 B / 29 lines |
| ref-04 | tests-refactor | extract shared trim helper in shout.mjs | outputs identical + `.trim()` exactly once | 669 B / 24 lines |

**Digest definition** (frozen in the manifest and in `manifest.mjs`): tree/seed digest is sha256
hex over files sorted ascending by relative POSIX path, each contributing
`utf8(path) || 0x00 || fileBytes || 0x00` (directory entries and mtimes excluded — therefore two
generations are byte-identical by digest regardless of write times). Single-file digests (verifier,
golden, runner) are sha256 hex of raw bytes. Prompt digests are sha256 hex of the utf8 rendered
prompt, rendered through the runner's own `buildArmPrompt` (imported by the generator, never
reimplemented).

**Manifest:** `evals/ablation-fixtures/manifest.json` — per task: id, category, seed/verifier/
golden digests, M/G prompt digests; top level: protocol source sha
`f3f021535d374f936e57899a3fa044938d135f3d`, runner file digest of `evals/ablation-run.mjs`,
planned model `opencode/hy4-flash-free`, runs per arm per task 2, order seed 42, timeout
900000 ms, freeze date 2026-12-10. Check command (generator `--check` mode):

```
node evals/ablation-fixtures/generate.mjs --check
```

Generator CLI: `--task <id> --out <dir>`, `--all --out <dir>` (materializes seed + assignment.json
only, sorted writes), `--write-manifest` (rewrites the freeze; used once to freeze, then stable).

**Runner changes (minimal, freeze-required):** the runner previously created an *empty* temp
workspace and used built-in synthetic tasks with no `verify`. Now (a) CLI/default tasks load from
the frozen manifest (`loadFrozenTasks`, `--manifest <path>` flag) with verifier commands and seed
dirs; (b) each run worktree (fake and real) materializes only seed + assignment.json via the shared
`materializeTask` — golden/verifier files never enter it (proven by fake-mode worktree inspection);
(c) real mode recomputes all manifest digests before starting and refuses with a typed
`AblationPreconditionError` on any drift (no rows, no model call); (d) `buildArmPrompt` honours the
frozen `goal`/`acceptanceCriterion`/`environment`/`closingFormat` variables, defaulting to the
exact pre-freeze strings when absent (injected test tasks render unchanged); (e) `--confirm-spend`
gate unchanged. Fake mode works against the frozen task list (24-row smoke: M 12/12, G 12/12
plumbing only).

**Deviations from pre-registration:** one representation deviation, protocol wins. The protocol
asks for a *base commit per task*; the seeds are content-addressed data directories, not commits,
so each task's base is frozen as its `seedDigest` instead of a git sha (the brief's manifest fields
define exactly this). No other frozen element conflicts: categories, 2 runs/arm/task, seed 42,
900000 ms timeout and planned model all match the pre-registration. GAP 2 (token limit) remains
open as pre-registered. Golden-application method in tests: temp git repo initialized in the
materialized worktree (`git init`), then `git apply golden.patch` via `child_process`.

**Verification:** targeted `node --test --import ./test/setup-env.mjs test/ablation-fixtures.test.mjs`
→ **19 tests, 19 pass** (~25 s: per-task seed-fails/golden-passes for all 12, generator
determinism digest equality, manifest check pass + tampered-temp-copy fail, drifted-manifest
real-mode refusal with injected exec never called, fake-mode worktree inspection);
`test/ablation-runner.test.mjs` still **11/11 pass**. `node --check` clean on all new/edited files.
Full suite `npm test` → **774 tests, 773 pass, 0 fail, 1 skipped** (755 base at f53b41c + 19 new;
pre-existing POSIX-symlink skip), 426 s.

**Exact real-run command (unchanged from D1; operator gate):**

```
node evals/ablation-run.mjs --arms m,g --runs-per-arm 2 --model opencode/hy4-flash-free --confirm-spend --timeout-ms 900000 --seed 42 --output-name ablation
```

Residuals unchanged from D1 (blind review/phase times uninstrumented, token limit open, p95 not
emitted, broken `docs/evals.md` link). New/changed files left uncommitted: `evals/ablation-run.mjs`
(edited), `evals/ablation-fixtures/**` (new: 12 fixtures + `manifest.mjs`, `generate.mjs`,
`manifest.json`), `test/ablation-fixtures.test.mjs` (new), this report append.

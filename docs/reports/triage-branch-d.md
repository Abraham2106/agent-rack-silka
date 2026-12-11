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

## TRIAGE-D3-ABLATION-RUN — execution BLOCKED at probe, systemic CLI failure (append, 2026-12-10)

**Status: BLOCKED — real execution NOT-DONE: 0 of 48 formal runs.** No model/provider call was
ever reached on any attempt; every attempt failed at local CLI argument parsing in ~3 s, before
any worker turn, verifier run, or provider traffic. Per the execution plan (probe failure on CLI
grounds → retry at most twice → if systemic, STOP and do not burn the budget), execution stopped
at the probe. The harness was **not** edited mid-experiment, and no prompt, fixture, manifest or
threshold was touched. `evals/reports/ablation.json` / `ablation.md` were **not** produced.

**Preconditions (verified before starting):** worktree `triage-d` clean at
`triage/d-ablation` @ `23bb1c5abd6c745fa33db83bc553df12ab559232`; `node
evals/ablation-fixtures/generate.mjs --check` → `manifest OK`, exit 0; dry refusal without
`--confirm-spend` → exit 2, `error[ablation-precondition]: real mode requires --confirm-spend …
No provider was called.`; `opencode --version` → `1.19.6`; `node --version` → `v24.22.3`;
env presence only: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENCODE_API_KEY` all absent (no
values read). Runner mechanics read before running: `--tasks`/`--arms`/`--runs-per-arm` filters
exist; there are **no** incremental writes and no resume (JSON+Markdown are written only at the
end of an invocation), so per-task batching with `--output-name` per batch was the planned
checkpointing mechanic. Batching was never reached.

**Probe attempts (exact commands, in order).** Locked definition unchanged throughout:
`--model opencode/hy4-flash-free --confirm-spend --timeout-ms 900000 --seed 42`.

1. Runner probe (smallest supported single run), 2026-12-10T13:44:57-06:00 → 13:45:01-06:00
   (shell wall 3.9 s): `node evals/ablation-run.mjs --tasks bug-01 --arms m --runs-per-arm 1
   --model opencode/hy4-flash-free --confirm-spend --timeout-ms 900000 --seed 42
   --output-name probe`. Node exit 0. Only row: arm M, task bug-01, runIndex 1, `success:
   false`, `excluded: false`, `wallMs: 2580.63`, `tokensReported: null`, `costUsd: null`,
   `failureReason: "model exited with code 1"`. Artifacts: `evals/reports/probe.json`,
   `probe.md`, log `evals/reports/ablation-batch-probe.log`.
2. Diagnostic retry 1 (between attempts 1 and 3, same session): a script in the approved temp
   dir replicating the runner's exact invocation via `scripts/benchmark/run.mjs`
   (`isolatedOpencodeConfig` + `opencodeInvocation` + `runProcess`), same M/bug-01 prompt, same
   model, same `materializeTask` seed worktree, but capturing the stdout/stderr the runner
   discards on non-zero exit. Result: `STATUS 1`, `TIMEDOUT false`, `WALL_MS 3003`,
   `STDOUT_LEN 0`, `STDERR_LEN 2952` consisting solely of the `opencode run [message..]` help
   text (full transcript: `evals/reports/ablation-batch-probe-diag.log`). Worktree files before
   and after identical (`assignment.json`, `src/percent.mjs` unchanged — seed + assignment only;
   no golden or verifier file ever entered the worktree); the seed file was not modified,
   i.e. no worker turn executed.
3. Runner probe retry 2 (after a 5 s sleep), 2026-12-10T13:46:20-06:00 → 13:46:26-06:00:
   same command as attempt 1 with `--output-name probe2`. Node exit 0. Only row identical in
   kind: M/bug-01, `success: false`, `excluded: false`, `wallMs: 2640.58`, `tokensReported:
   null`, `costUsd: null`, `failureReason: "model exited with code 1"`. Artifacts:
   `evals/reports/probe2.json`, `probe2.md`, log `evals/reports/ablation-batch-probe2.log`.

**Cause (evidence, not inference beyond the captures):** the runner's OpenCode invocation
(`scripts/benchmark/run.mjs`, `opencodeInvocation`) always adds `--standalone` on the non-Silka
path: `opencode run --format json --auto --standalone --title "silka-ablation" -m
opencode/hy4-flash-free "<prompt>"`. The installed CLI is opencode `1.19.6`, and neither
`opencode run --help` nor `opencode --help` contains a `standalone` option (checked
programmatically: match = False for both; the captured stderr help lists no such flag). The
invocation therefore fails at CLI argument parsing, deterministically, in ~2.6–3.0 s with empty
stdout, before any provider call — identically on all three attempts, so not transient. Ruled
out on observed evidence: the model id exists (`opencode models` lists
`opencode/hy4-flash-free`); an OpenCode credential is present in
`~/.local/share/opencode/auth.json` (`opencode auth list`, names/methods only, no values read);
the failure precedes any auth or provider interaction anyway (help text to stderr, zero stdout
bytes, no worktree change).

**Results, plainly:** formal runs completed **0/48**, formal runs failed **0** (none started).
Probe rows: 2 runner rows (both the M/bug-01 failure above; `excluded: false` because the
runner marks exclusion only when the exec throws before first output, whereas a non-zero model
exit is recorded as a non-excluded `success: false` result) plus 1 manual diagnostic replication
(not a dataset row). Per-arm success with Wilson intervals, paired diff with bootstrap,
median tokens/time, and cost sums with coverage are **not computable — n=0 formal runs**; no
numbers are reported or invented. Token/cost coverage on every attempt: 0 reported (null
stays null; nothing was estimated, and no provider-reported cost exists because no provider was
called). These probe failures are plumbing/CLI evidence only, not ablation results.

**Deviations from pre-registration:** the 3 probe attempts (2 runner rows + 1 diagnostic
replication) are extra pre-provider failures outside the 48-run definition, spent per the
execution plan's probe/retry protocol. No other deviation: prompts, fixtures, manifest,
thresholds, model, seed and timeout were never changed; batching/mechanical merging was never
reached. Exclusion rule was not invoked for any formal row (there are none).

**Sanity after attempts:** targeted tests `node --test --import ./test/setup-env.mjs
test/ablation-runner.test.mjs test/ablation-fixtures.test.mjs` → **30 tests, 30 pass, 0 fail**
(11 runner + 19 fixtures), exit 0; `node evals/ablation-fixtures/generate.mjs --check` again →
`manifest OK`, exit 0 (the freeze did not move). Git status: only this report append modified;
probe artifacts and logs sit under git-ignored `evals/reports/`.

**Final state: PARTIAL/BLOCKED — 0 of 48 formal runs completed; execution stopped at the probe
per plan.** Next step is an operator/integrator decision, not a mid-experiment fix: repair the
harness for opencode 1.19.6 (e.g. drop/update `--standalone` in `opencodeInvocation`, or pin a
CLI that accepts it), re-freeze/re-register if any frozen byte changes, then rerun the locked
command unchanged.

## TRIAGE-D4-HARNESS-FIX-RERUN — harness repair and transparent re-freeze (append, 2026-12-10)

**Status: harness repaired and manifest transparently re-frozen; probe and locked execution
follow in the v2 section below.** The D3 section above is preserved unchanged as history. This
package was explicitly authorized to repair the harness before rerunning (operator spend
go-ahead for the locked free-tier model stands). No commit; changes left uncommitted.

### Step 1 audit — every `--standalone` site and provenance

Grep of `src/`: **no matches**. `scripts/`: only `scripts/benchmark/run.mjs` — the invocation
builder at line 325 (`const standalone = silka ? '' : '--standalone '`), its JSDoc (lines 304,
318), a report string (line 448), and the unrelated `--standalone-model` CLI flag name (lines 61,
418, 431, naming the solo model argument, not the opencode flag). `evals/`: one separate site,
`evals/lib/opencode.mjs:61` (`runOpenCode`, unconditional) — that adapter is **not** on the
ablation path and is untouched here (recorded as a residual). Precedent found outside the grep
scope: `shims/agent-shim.mjs` already capability-gates the flag (`opencodeHasStandalone`,
lines 643–650: spawnSync `opencode run --help`, regex over stdout+stderr; used at line 516) and
`test/containment.test.mjs:158` covers that shim helper only.

Provenance (`git log -S standalone -- scripts/benchmark/run.mjs` on HEAD): functionally
introduced by `6284018` (2026-11-22 16:56 −06:00, "feat(benchmark): runner de OpenCode con uso
real del proveedor"), which added `--standalone` unconditionally to the `opencode run` command.
Commit `04c68dc` (2026-11-22 18:29 −06:00, "fix(benchmark): aislar el camino solo de OpenCode y
abortar tareas que tocan el repo principal") then extracted `opencodeInvocation`, made the flag
solo-only, and added `isolatedOpencodeConfig`; its body and the code comments state the semantics
plainly: the solo path previously ran with the user's global OpenCode config (loading the
agent-rack, codegraph and unityMCP MCP servers and the global AGENTS.md, biasing the
comparison), so it now runs `--standalone` with its own `XDG_CONFIG_HOME` and an `mcp: {}` config —
verified at the time: that mode loads no MCP and writes in the cwd — while the Silka path stays
on the background service because only there is agent-rack reachable. **What `--standalone` did
on CLIs that supported it, on this evidence: it ran OpenCode as a private standalone process
instead of attaching to the background service, which (together with the isolated config)
kept global MCP servers and the global AGENTS.md out of the solo path.** (The later i18n commit
`e9d2704` also matches `-S` only because it translated the surrounding text.) Evidence for the
isolation semantics is strong (commit body + two JSDoc blocks + report string); no evidence in
the repo defines any other `--standalone` effect.

Callers affected by changing `opencodeInvocation`: `scripts/benchmark/run.mjs` `opencodeRunner`
(line 342; benchmark solo and Silka runners, line 454) and `evals/ablation-run.mjs`
`defaultOpencodeRun` (line 299; both ablation arms M and G, `silka: false`), plus the direct
unit calls in `test/benchmark-runner.test.mjs`. No other importer exists (grep).

### Step 2 fix — capability detection, tests first

Tests were written and run RED first (3 failures: help-without-flag still emitted the flag,
counting help runner saw 0 calls, throwing help runner still emitted the flag), then the fix
made them pass. Mechanism: `opencodeInvocation` gains an injectable `helpRunner` (default: a
synchronous spawnSync of `opencode run --help` with `shell: true` for Windows shims, timeout
15 s, stdout+stderr combined — the same seam shape as `shims/agent-shim.mjs`). The boolean
result is cached in a module-level `WeakMap` keyed by the help runner; the production default
runner is a stable singleton, so the probe runs **exactly once per process**. `--standalone ` is
included in its historical position (after `--auto`, before `--title`) only when the help text
matches `/--standalone/` and the path is not Silka; the Silka path never probes. Everything else
in the invocation (argument order, quoting, env construction, `mode` strings) is byte-identical.
**Failure policy: if help cannot be obtained (runner throws or returns no match), omit the flag —
because an unsupported flag fails deterministically at CLI argument parsing (the D3 failure),
whereas omitting it still runs the turn under the isolated config, so the installed CLI remains
a usable experiment environment instead of a hard refusal.**

Changed test expectations, enumerated (`test/benchmark-runner.test.mjs`): (1) the old
"solo path only runs with --standalone" test is replaced by a conditioned test asserting
byte-exact argv both ways — fake help without the flag yields
`opencode run --format json --auto --title "bench-T1-solo" -m opencode/hy4-flash-free "Hola \"mundo\""`,
fake help with it yields the same string with `--standalone ` restored in its historical
position (env/mode/runner assertions from the old test retained); (2) new test: same injected
help runner across three invocations → call count exactly 1; (3) new test: throwing and empty
help runners → flag omitted; (4) the Silka-path test gains an assertion that the help runner is
never called on that path (call count 0). Two stale prose strings in `run.mjs` (the
`isolatedOpencodeConfig` JSDoc line and the benchmark report limit line) were reworded to the
conditioned form; no behavior there.

### Step 3 transparent re-freeze

Reason: opencode 1.19.6 rejects `--standalone` (absent from `run --help`), causing the D3 probe
failure; the fix above changes `scripts/benchmark/run.mjs`, a runner dependency the D2 manifest
did not digest. The generator already had a freeze mode (`--write-manifest`, used for D2), so it
was reused — no new mode and no hand-edited JSON. `evals/ablation-fixtures/manifest.mjs` now
records two new top-level fields, `benchmarkHarnessFile` (`scripts/benchmark/run.mjs`) and
`benchmarkHarnessDigest` (sha256 of the raw file, same single-file definition as the runner
digest), and `--check` validates both via `TOP_LEVEL_FIELDS`. Digests of the harness file:
before the fix `ede780a0bafec5321e89378a7f2cedcc264b10ae5f9eab572d602e7e74420376` (sha256 of
`HEAD:scripts/benchmark/run.mjs`), after `f1e901dacd6cfb06faa7e7ddf9926a3a2ae5967330726c7126ac21ef50503f9e`
(the new `benchmarkHarnessDigest`). Regeneration diff (old D2 manifest saved before, `git diff
--no-index`):

```diff
@@ -4,6 +4,8 @@
   "protocolSourceSha": "f3f021535d374f936e57899a3fa044938d135f3d",
   "runnerFile": "evals/ablation-run.mjs",
   "runnerDigest": "4bf40f89ca74c98377a269b67b11e5bf8e5acaaa263db5625931c6344ecc8f60",
+  "benchmarkHarnessFile": "scripts/benchmark/run.mjs",
+  "benchmarkHarnessDigest": "f1e901dacd6cfb06faa7e7ddf9926a3a2ae5967330726c7126ac21ef50503f9e",
   "plannedModelId": "opencode/hy4-flash-free",
   "runsPerArmPerTask": 2,
   "orderSeed": 42,
```

Only those two lines changed: **`runnerDigest`, every task `seedDigest`/`verifierDigest`/
`goldenDigest`, and every rendered M/G prompt digest are byte-identical to the D2 freeze**
(task digests unchanged, proven by the diff above having no other hunks). Tamper coverage
extended in `test/ablation-fixtures.test.mjs`: the frozen-set test asserts the new fields equal
the actual file digest, and the existing tamper test now also zeroes `benchmarkHarnessDigest`
and asserts a named drift. `node evals/ablation-fixtures/generate.mjs --check` → `manifest OK`
after regeneration.

## TRIAGE-D4 execution v2 — probe BLOCKED again, new systemic cause isolated, formal runs NOT-DONE (append, 2026-12-10)

**Status: BLOCKED at the probe — 0 of 48 formal runs.** The `--standalone` capability fix works
(the installed CLI no longer rejects the invocation at argument parsing), but the single locked
probe then hung for the full 900 s timeout without any worker turn reaching generation. Per this
package's step-4 rule (systemic probe failure → stop, do not burn the budget), the locked
48-run command was **not** started, the harness was **not** edited again mid-package, and
`evals/reports/ablation.json` / `ablation.md` were **not** produced. A/B diagnostics below prove
the remaining cause; the one-line-class repair is recorded for the next authorized package, not
applied here.

**Execution order and probe outcome.** Preconditions: `generate.mjs --check` → `manifest OK`;
`opencode --version` → `1.19.6`; `node --version` → `v24.22.3`. Probe (locked definition:
bug-01, arm M, 1 run, `opencode/hy4-flash-free`, `--confirm-spend`, `--timeout-ms 900000`,
`--seed 42`, `--output-name probe-d4`): instance created in the materialized seed worktree at
2026-12-10T19:56:44Z (isolated config `silka-bench-cfg-*` loaded, `init` logged), row written at
`generatedAt` 2026-12-10T20:11:44.535Z. The single row: `success: false`, `excluded: false`,
`wallMs: 902988.38`, `tokensReported: null`, `costUsd: null`,
`failureReason: "timeout after 900000 ms"`. Artifacts: `evals/reports/probe-d4.json`,
`probe-d4.md`, log `evals/reports/probe-d4.log`. Read-only inspection of the local opencode log
for that window shows **zero** log lines after `init` (19:56:44Z) until the kill, and zero lines
mentioning `hy4-flash-free`: no session-generation request was ever sent, so no worker turn
executed and the verifier never ran. This timeout is therefore **not** a genuine task outcome
(it is pre-first-output systemic), unlike a timeout after model output, which pre-registration
counts as a result.

**Cause isolation (two diagnostics, disposable worktrees, not dataset rows).**

- **A — exact replica** (same `isolatedOpencodeConfig` + `opencodeInvocation` + `runProcess`,
  same bug-01 M prompt/worktree, 60 s cap): `STATUS 1 TIMEDOUT true WALL_MS 60391`,
  `STDOUT_LEN 0`, `STDERR_LEN 0` (`evals/reports/probe-d4-diag.log`). The hang reproduces
  deterministically in 60 s, with no output at all.
- **B — single-variable variant** (byte-identical command/cwd/env/prompt, but the child stdin is
  ended immediately, `child.stdin.end()`): `STATUS 0 TIMEDOUT false WALL_MS 30301`,
  `STDOUT_LEN 20463` of JSONL (`step_start`, `text` events from `hy4-flash-free`),
  `STDERR_LEN 0` (`evals/reports/probe-d4-diagb.log`). The turn completes in ~30 s.

Only stdin handling differs between A and B, so the cause is isolated: **`runProcess` in
`scripts/benchmark/run.mjs` spawns with a piped stdin it never ends, and opencode 1.19.6
`opencode run` without `--standalone` waits for stdin EOF before generation** (the
`--standalone` CLIs of 2026-11-22 evidently did not, which is why the same harness worked then;
`evals/lib/opencode.mjs` already ends stdin for its own adapter). Diagnostic B did execute one
real model turn in a throwaway worktree (deleted afterwards, no row recorded, no verifier run);
it is plumbing evidence only and must not be read as a result. **Recommended next repair (not
applied here): end stdin in `runProcess` (`child.stdin.end()` after spawn), add a regression
test through the spawn seam, transparently re-freeze `benchmarkHarnessDigest` again (same
two-field mechanism, task digests untouched), then rerun the locked command unchanged.**

**Counts and aggregates.** Formal runs completed **0/48**, formal runs failed **0** (none
started). Probe/diagnostic rows: 1 runner probe row (the timeout above) + diagnostic A (no row)
+ diagnostic B (no row). Per-arm success with Wilson 95% intervals, paired diff with
task-clustered bootstrap (seed 42), median tokens/wall among reported, and cost sums with
coverage are **not computable — n=0 formal runs**; no numbers are reported or invented, and
there are no negative formal results to state (there are no formal results at all). Token/cost
coverage on the probe row: 0 reported (null stays null). Independent recount (temp script over
`evals/reports/probe-d4.json`): `probe-d4 rows: 1` — M/bug-01/run 1, `success: false`,
`excluded: false`, `tokensReported: null`, `costUsd: null`,
`failureReason: "timeout after 900000 ms"`, `wallMs: 902988.38`; `ablation.json exists: false`,
`ablation.md exists: false`.

**Deviations from pre-registration:** the two diagnostic replications (A exact replica, B
stdin-ended variant) are extra pre-formal plumbing outside the 48-run definition, spent to
isolate the systemic cause after the probe failure (the same diagnostic pattern as D3). No
prompt, fixture, manifest (beyond the authorized pre-run re-freeze above), threshold, model,
seed, timeout or sample change was made during or after the probe; batching/checkpoint merging
was never reached. The exclusion rule was not invoked for any formal row (there are none); the
probe row's `excluded: false` is the runner's timeout classification, retained as recorded, but
it is not a formal result.

**Verification after the probe:** targeted `node --test --import ./test/setup-env.mjs
test/benchmark-runner.test.mjs test/ablation-runner.test.mjs test/ablation-fixtures.test.mjs` →
**40 tests, 40 pass, 0 fail** (10 benchmark + 11 runner + 19 fixtures; the benchmark file grew
8 → 10 from the conditioned/cache/failure tests). Full suite `npm test` → **776 tests, 775 pass,
0 fail, 1 skipped** (pre-existing POSIX-symlink skip), 172.4 s. Delta vs the D2 base of 774:
**+2 tests**, exactly the two net-new benchmark tests (cache-count and detection-failure);
fixture assertions were added inside existing tests, so that file's count is unchanged.
`node --check` clean on every touched file; `node evals/ablation-fixtures/generate.mjs --check`
at the end → `manifest OK`.

**Final state: BLOCKED — 0 of 48 formal runs completed.** Next step is again an
operator/integrator decision: authorize the stdin-EOF repair in `runProcess` (with its own
transparent re-freeze of `benchmarkHarnessDigest`), then rerun the locked command unchanged.
Residuals carried over: `evals/lib/opencode.mjs:61` still passes `--standalone` unconditionally
on its separate adapter path (untouched, not on the ablation path); blind review/phase times
uninstrumented and token limit open, as in D1–D3. Changes left uncommitted:
`scripts/benchmark/run.mjs`, `evals/ablation-fixtures/manifest.mjs`,
`evals/ablation-fixtures/manifest.json`, `test/benchmark-runner.test.mjs`,
`test/ablation-fixtures.test.mjs`, this report (D3 section preserved above); probe/diagnostic
artifacts and logs under git-ignored `evals/reports/`.

## TRIAGE-D5-STDIN-FIX-RERUN — stdin EOF repair, re-freeze #2, probe PASS (append, 2026-12-10)

**Status: repair applied and transparently re-frozen; locked probe PASS; formal 48-run execution
follows in the v3 section below.** The D3 and D4 sections above are preserved unchanged as history.
No commit; changes left uncommitted. Operator spend go-ahead for the locked free-tier model stands.

### Step 1 audit — `runProcess` and its callers on the ablation path

`runProcess` in `scripts/benchmark/run.mjs` (line 103) spawned with `shell: true` (piped stdin by
default), collected stdout/stderr, armed the timeout kill, and resolved on `close`/`error` — but it
never wrote stdin and never ended it. The prompt travels as a shell argument in the
`opencodeInvocation` command string (not stdin), so there was no input write to finish; the missing
step was simply the EOF. Repo-wide grep for `runProcess` finds exactly two callers, both on this
path: `opencodeRunner` in the same file (line 379; benchmark solo/Silka runners, fixed banner
`OPENCODE_TIMEOUT_MS`) and `defaultOpencodeRun` in `evals/ablation-run.mjs` (line 300; both ablation
arms M and G, `silka: false`). No other importer exists. **Where the fix belongs:** immediately
after the output-collection handlers are attached and before the promise awaits exit — stdin is
ended (with any input, if supplied) while the timeout timer stays armed, so output collection and
the timeout kill path are unchanged.

**Separate-copy check — `evals/lib/opencode.mjs` REFUTED for this bug.** Its `runOpenCode` already
ends stdin after writing the prompt (`child.stdin.end(String(prompt))`, line 86, with a stdin error
swallow on line 85), so it does not duplicate the never-end-stdin hang and no test demonstrates the
same hang there; it is therefore **not** fixed here and is recorded as a named residual instead: that
adapter still passes `--standalone` unconditionally (line 61), which opencode 1.19.6 rejects at
argument parsing (the D3 failure mode, a different bug, not on the ablation path).

### Mechanism and diagnostic evidence recap (D4, re-verified by reading the code)

D4 probe bug-01/M hung to the 900000 ms timeout with zero generation. Diagnostic A (exact
`runProcess` replica) timed out at 60 s with 0 bytes; diagnostic B (identical invocation plus
`child.stdin.end()`) exited 0 in 30.3 s with 20463 bytes of JSONL turns. Cause: opencode 1.19.6
non-standalone `run` waits for stdin EOF before generation, and `runProcess` never sent it.

### Step 2 fix — tests first (RED), then the minimal repair (GREEN)

Pre-fix `runProcess` took no stdin input at all, so the minimal shared-helper repair adds an
optional `input` option: write it via `child.stdin.end(input)` (or `child.stdin.end()` when no
input is supplied), attach a stdin `error` swallow, and guard the end in try/catch so an
already-exited child cannot throw. Existing callers pass no `input`, so argv, env, timeout and
collection behavior are byte-identical; only the missing EOF is added. No other behavior change.

New tests in `test/benchmark-runner.test.mjs` use a real fake child (`node` script) that emits
output only after stdin EOF — the diagnosed CLI shape — with short test clocks:

- RED on the pre-fix code: `processes: runProcess ends stdin after writing input so an EOF-gated child completes`
  and `processes: runProcess with no stdin input still ends stdin cleanly` both failed by timeout
  (timedOut true at the 3000 ms test clock; 12 pass / 2 fail in the file).
- GREEN after the fix (same file, **14 tests, 14 pass**): the two tests above complete in ~170 ms
  with the fake receiving byte-identical stdin (`payload-ñ-123\nsecond line`) and intact argv
  (`['gated-arg']`, the gating-state argv expectations of the pre-existing conditioned
  `--standalone` test byte-unchanged); plus the two guard tests that already passed pre-fix and
  still pass —
  `processes: runProcess ending stdin for an already-exited child does not throw` (100000-byte
  input to an instantly-exiting fake resolves status 0) and
  `processes: runProcess timeout kill still works when the child ignores EOF and hangs`
  (900 ms test clock → `timedOut: true`).

### Step 3 transparent re-freeze #2

Regenerated only through the existing path (`node evals/ablation-fixtures/generate.mjs
--write-manifest`, no hand-edited JSON); pre-write manifest saved to temp and diffed with
`git diff --no-index` (single hunk, exit 1 from diff itself):

```diff
@@ -5,7 +5,7 @@
   "runnerFile": "evals/ablation-run.mjs",
   "runnerDigest": "4bf40f89ca74c98377a269b67b11e5bf8e5acaaa263db5625931c6344ecc8f60",
   "benchmarkHarnessFile": "scripts/benchmark/run.mjs",
-  "benchmarkHarnessDigest": "f1e901dacd6cfb06faa7e7ddf9926a3a2ae5967330726c7126ac21ef50503f9e",
+  "benchmarkHarnessDigest": "2c36a2797003733aa3b52519c1cbeb1933da3ab7204fe6d41d92c21953be0ffe",
   "plannedModelId": "opencode/hy4-flash-free",
   "runsPerArmPerTask": 2,
   "orderSeed": 42,
```

**Only the `benchmarkHarnessDigest` line changed** (`f1e901da…` → `2c36a279…`):
`runnerDigest`, every task `seedDigest`/`verifierDigest`/`goldenDigest` and every rendered M/G
prompt digest are byte-identical to the D4 freeze, and `evals/ablation-run.mjs` was not touched.
`node evals/ablation-fixtures/generate.mjs --check` → `manifest OK` after regeneration; the
tamper test stays green in the targeted suites below.

### Step 4 probe — PASS

Locked single run (bug-01, arm M, `--model opencode/hy4-flash-free --confirm-spend
--timeout-ms 900000 --seed 42 --output-name probe-d5`), 2026-12-10T20:19:03Z → 20:19:41Z
(shell wall 37.2 s), node exit 0. Row: `success: true`, `excluded: false`, `wallMs: 36067.19`,
`tokensReported: 120906`, `costUsd: 0` (reported, coverage 1/1), `failureReason: null` — a real
worker turn executed and the verifier passed against the materialized worktree, in tens of
seconds rather than the 900 s timeout. Artifacts: `evals/reports/probe-d5.json` / `probe-d5.md`,
log `evals/reports/probe-d5.log`. The probe row is pre-formal plumbing evidence (the D3/D4 pattern)
and is not part of the 48 formal runs.

### Health-check note — chg batch inspection (2026-12-10, 16:31–16:33 local / 22:31–22:33Z)

Integrator health check at 16:31 local found the chg batch runner alive since 14:37:20 local
(20:37:20Z, ~1 h 54 m elapsed, ~25 s CPU, 14.9 MB working set), no `ablation-chg.json` yet, and
`ablation-batch-chg.log` at 1228 bytes with only the startup deprecation-warning fragment. Inspection
(read-only; no process killed, nothing restarted, no parameter changed):

- Log/artifacts: the runner writes **no per-run artifacts and no progress lines** — JSON/Markdown are
  written only after `runAblation` returns, and stdout carries only the startup lines — so log silence
  is expected whether runs progress or not; `ablation-batch-chg.log` last written 14:37:23 local,
  unchanged since. Progress must be read from the process tree.
- Process tree at 16:31:51 local: batch runner `node.exe` PID **12588** (started 14:37:20, age
  6871 s, CPU 25.3 s, WS 14.9 MB — awaiting children, as designed) with exactly one live child chain:
  `cmd.exe` PID 42856 (started 16:19:11) → `opencode.exe` PID 29664 (started 16:19:12, age 760 s,
  CPU 39.7 s, WS 407 MB). The child's command line carries the **chg-04** prompt (last task of the
  batch) **with the guided appendix present**, i.e. arm **G** of chg-04. Because the runner executes
  tasks and pairs sequentially (chg-01 → chg-04), reaching a chg-04 child proves the chg-01…03 pairs
  (12 runs) already completed and this child turns over from a predecessor that exited at ~16:19;
  the exact chg-04 runIndex/orderIndex (13–16) is not externally observable (no per-run artifacts).
- Snapshots 16:32:04 → 16:32:50 → 16:33:04 local: the same opencode child age 772 → 818 → 832 s,
  CPU flat at 39.7–39.8 s, WS flat ~407 MB, **no tool descendants** — consistent with a worker
  waiting on a slow/contended provider stream, not local computation. The shared opencode log tail
  at inspection shows only unrelated desktop-server lines (22:31:46Z).
- **Decision: progressing, keep waiting on the same shell — no kill.** At the last snapshot the
  child's age (832 s) was still **inside** the runner's own 900000 ms per-run timeout, so the
  "timeout should have fired but did not" condition is not met; if the child stays stuck the runner's
  timer (~16:34:12 local) kills the tree itself and records the timeout row faithfully. Killing the
  child, restarting the batch, or launching any duplicate was rejected on this evidence. The locked
  plan continues unchanged: ref batch after chg completes.

### Integrator check-in — between-batch state, duplicate verification, ref launch (2026-12-10, 16:37–16:40 local)

At 16:37:01 local the integrator measured: `ablation-chg.json` landed 16:34:14 local, the chg runner
exited, no `ablation-run.mjs` process alive, no `ablation-batch-ref.log` / `ablation-ref.json`, and no
report writes since the 16:33:14 health-check note; bug+chg verified independently at 32/48 rows
(chg: M 4/8 Wilson [0.215, 0.785], G 5/8 [0.306, 0.863], 8 pairs, net G−M +1 — matches the batch
artifact). **State confirmation: the chg completion notification did resume this session; the pause
was an intentional between-batch analysis step, not a lost notification** — in order: chg row-pattern
review (first 9 runs passed, then 7 consecutive 900 s timeouts), a 90 s-capped provider diagnostic
(22:34:32Z–22:36:06Z: `STATUS 1 TIMEDOUT true`, 0 stdout/stderr bytes — the free-tier stall still
live at that moment), bug+chg merge/recount into `ablation.json`/`ablation.md`, targeted suites
(44/44), and the full suite (780 tests, 779 pass, 1 skipped), which is why no report write landed
between 16:33 and the integrator's 16:37 snapshot. **Duplicate check (16:40:46 local / 22:40:46Z,
just before launch): no `ablation-run.mjs` node process alive; `ablation-batch-ref.log` absent;
`ablation-ref.json` absent** — a single ref batch can start without duplication. Per the integrator's
check-in direction, the locked ref batch then launches exactly once, parameters unchanged
(`--tasks ref-01,ref-02,ref-03,ref-04 --arms m,g --runs-per-arm 2 --model opencode/hy4-flash-free
--confirm-spend --timeout-ms 900000 --seed 42`), recorded in the v3 execution aggregates below when
it completes.

## TRIAGE-D6-ABLATION-CLOSEOUT — independent recompute and honest close (append, 2026-12-10)

**Status: COMPLETE — 48 of 48 planned valid runs recorded (16 + 16 + 16 rows, 0 excluded).**
This is a closeout/analysis package only: no new model or provider call, no parameter change, no
edit to the harness, fixtures, manifest, runner or tests. The D5 session died on a free-usage
limit after execution finished; this continuation recomputes every number below from the three
batch artifacts and applies the protocol's own adoption rule. The D3 blocked probe, D4
refreeze/probe history and D5 stdin-fix/probe/health-check history above stay untouched.

Worktree `triage-d` (branch `triage/d-ablation` @ `23bb1c5abd6c745fa33db83bc553df12ab559232`),
all pre-existing uncommitted D3–D5 work preserved. Recompute method: standalone script
`C:\Users\solan\AppData\Local\Temp\opencode\ablation-closeout-recompute.mjs` (written under the
approved Temp dir, no repo imports, no repo writes, no network): own Wilson score z=1.9599639845,
own median over finite reported values, own task-clustered paired bootstrap (seed 42, 10000
resamples, percentile 2.5/97.5, both repetitions of each task kept together). It reads only the
three JSON artifacts. As a cross-check, every per-batch statistic it produced equals that
artifact's own `aggregates` / `paired` fields; the combined figures below are recomputed from the
48 merged rows, not copied from any report.

### Artifacts (independent SHA-256 of raw bytes)

| artifact | rows | sha256 |
| --- | --- | --- |
| `evals/reports/ablation-bug.json` | 16 | `83a940933966613f11b9898ca191ccd9768f5b1fb9c518ec3f652adb42b64513` |
| `evals/reports/ablation-chg.json` | 16 | `cfaaeebd83dfb97fbabfe1356c18e9570c3ec30d6240cd294d101f6d50591891` |
| `evals/reports/ablation-ref.json` | 16 | `9175210f014d2b2324be9b1e3b5e009f57e6b44661ac788d6fd34f495f3ebdda` |

All three match the recorded `83a94093…`, `cfaaeebd…`, `9175210f…` prefixes.

### Batch-by-batch recomputation (my numbers)

| batch | arm | verified | Wilson 95% | median tokens (n) | median wall ms (n) | cost USD sum (n, coverage) |
| --- | --- | --- | --- | --- | --- | --- |
| bug | M | 8/8 | [0.6756, 1.0000] | 162345 (8) | 40156.03 (8) | 0 (8, 1.000) |
| bug | G | 8/8 | [0.6756, 1.0000] | 193459 (8) | 59504.95 (8) | 0 (8, 1.000) |
| chg | M | 4/8 | [0.2152, 0.7848] | 141559 (5) | 542449.96 (8) | 0 (5, 0.625) |
| chg | G | 5/8 | [0.3057, 0.8632] | 210257 (5) | 116194.55 (8) | 0 (5, 0.625) |
| ref | M | 7/8 | [0.5291, 0.9776] | 162810 (7) | 44364.29 (8) | 0 (7, 0.875) |
| ref | G | 7/8 | [0.5291, 0.9776] | 209654 (7) | 64955.245 (8) | 0 (7, 0.875) |

| batch | pairs | G wins | M wins | ties | net G−M | paired bootstrap 95% |
| --- | --- | --- | --- | --- | --- | --- |
| bug | 8 | 0 | 0 | 8 | 0 | [0, 0] |
| chg | 8 | 1 | 0 | 7 | +1 | [0, 0.375] |
| ref | 8 | 0 | 0 | 8 | 0 | [0, 0] |

Failures by batch (all `excluded: false`, i.e. real results): chg M — chg-03#1, chg-03#2,
chg-04#1, chg-04#2 (all `timeout after 900000 ms`); chg G — chg-03#2, chg-04#1, chg-04#2
(timeouts); ref M — ref-01#1 (`timeout after 900000 ms`); ref G — ref-01#1 (`model exited with
code 1`); bug — none. Token/cost nulls are left missing: 6 nulls per arm in chg, 2 per arm in
ref, 0 in bug.

### Combined recomputation (48 rows, 24 pairs)

| arm | verified | Wilson 95% | median tokens (n) | median wall ms (n) | cost USD sum (n, coverage) | tokens / verified task |
| --- | --- | --- | --- | --- | --- | --- |
| M | 19/24 | [0.5953, 0.9076] | 160937.5 (20) | 43987.665 (24) | 0 (20, 0.8333) | 166167.05 |
| G | 20/24 | [0.6415, 0.9332] | 209955.5 (20) | 66880.09 (24) | 0 (20, 0.8333) | 288895.85 |

Pairs: 24 complete, G wins **1** (chg-03#1), M wins **0**, ties **23**, net **G−M = +1**;
mean paired difference 0.0417; task-clustered bootstrap 95% (seed 42, 10000 resamples)
**[0, 0.125]**; no unmatched pair. Tokens per verified task = reported-token sum over all
runs divided by verified tasks, failed attempts' tokens in the numerator (M 3157174/19,
G 5777917/20).

**Explicit comparison with the integrator's numbers (no adjustments made to mine).** All
numeric aggregates match: M 19/24 Wilson [0.5953, 0.9076], medianTokens 160937.5 (n=20),
medianWallMs 43987.665, costSum 0 (n=20); G 20/24 Wilson [0.6415, 0.9332], medianTokens
209955.5 (n=20), medianWallMs 66880.09, costSum 0 (n=20); pairs 24, G wins 1, M wins 0,
ties 23, net +1. **Finding (label only):** the integrator wrote "medianWallMs 43987.665 /
66880.09 (n=20 reported)" — the wall medians are in fact computed over **24** rows per arm,
not 20. Every one of the 24 non-excluded rows has a numeric `wallMs` (each artifact's own
`aggregates` records `nWallReported: 8` per batch). Restricting to the 20 token-reported rows
would give M 42208.1 / G 59084.06 ms; excluding the timeout rows gives M 41926.22 (n=19) /
G 63207.54 (n=21) ms — neither reproduces the quoted medians. The n=20 belongs to token and
cost coverage only; the median values are correct, the sample-size label is not.

### Binding verification

- `node evals/ablation-fixtures/generate.mjs --check` →
  `manifest OK: C:\Users\solan\AppData\Local\silka\wt\agent-rack-ab4a0bc3\triage-d\evals\ablation-fixtures\manifest.json`, exit `0`.
- Independent `Get-FileHash -Algorithm SHA256`:
  `scripts/benchmark/run.mjs` = `2c36a2797003733aa3b52519c1cbeb1933da3ab7204fe6d41d92c21953be0ffe`
  and `evals/ablation-run.mjs` = `4bf40f89ca74c98377a269b67b11e5bf8e5acaaa263db5625931c6344ecc8f60`
  — byte-identical to manifest `benchmarkHarnessDigest` and `runnerDigest`.
- `git diff --stat 23bb1c5 -- evals/ablation-fixtures/manifest.json` →
  `evals/ablation-fixtures/manifest.json | 2 ++`, `1 file changed, 2 insertions(+)`. The single
  hunk adds only `benchmarkHarnessFile: "scripts/benchmark/run.mjs"` and
  `benchmarkHarnessDigest: "2c36a279…"` after `runnerDigest`; `runnerDigest`, every task
  `seedDigest` / `verifierDigest` / `goldenDigest` and every M/G prompt digest are unchanged
  from the D2 freeze (D4/D5 harness-field refreezes only).

### Targeted tests after execution

`node --test --import ./test/setup-env.mjs test/ablation-runner.test.mjs test/ablation-fixtures.test.mjs`
→ **tests 30, pass 30, fail 0, skipped 0**, exit 0 (11 runner + 19 fixtures). The full suite was
deliberately **not** run here: sibling sessions are saturating the machine; the integrator will
run it at merge time on main.

### Adoption rule — quoted and applied

Protocol `docs/experiments/worker-guidance-ablation.md` (verbatim):

> **Regla de adopción:** mantener M por defecto. Considerar G solo si, con los 24 pares, gana al menos 3 tareas verificadas netas, el intervalo del 95 % para la diferencia pareada no cruza cero, no aumenta violaciones, no baja la mediana de calidad y no aumenta más de 10 % ni la mediana de tiempo del worker ni los tokens por tarea verificada. Si faltan métricas requeridas, declarar inconcluso. Publicar resultados negativos e inconclusos igual que los favorables. Si G muestra una ventaja solo en una categoría, registrarla como hipótesis para una confirmación nueva, no como regla general. No utilizar este ensayo como evidencia de que otro modelo, otro runner o una política de permisos más amplia funciona mejor.

Application to the recomputed numbers: **INCONCLUSIVE (inconcluso) by the rule's own
missing-metrics clause** — the blinded 0–2 quality median, phase-level worker time and
perimeter-violation tracking are uninstrumented here (GAP 6), so a required metric is absent and
the rule says "declarar inconcluso". On the metrics that do exist, every stated gate for G also
fails: net **+1** verified task is below the required **≥3**; the paired 95% interval
**[0, 0.125]** touches/includes zero; tokens per verified task rise from **166167.05** (M) to
**288895.85** (G), i.e. **+122728.797 / +73.86 %**, above the 10 % cap; the observed total-wall
median rises from **43987.665** to **66880.09 ms**, **+22892.425 ms / +52.04 %**, above 10 %
(descriptive proxy only — the protocol's worker-phase time was not measured). No violation
increase is observable because violations are not recorded as a field. **G is NOT adopted; keep M
by default.** The single G win is chg-03#1 in the small-change category only: per the rule, a
category-only advantage is a hypothesis for a new confirmation, not a general rule. Negative and
inconclusive results are published like favourable ones.

### Deviations from pre-registration

- **Batching mechanics:** the 48 runs were collected as three sequential invocations
  (`--tasks bug-01..bug-04`, `chg-01..chg-04`, `ref-01..ref-04`, each with `--arms m,g
  --runs-per-arm 2 --model opencode/hy4-flash-free --confirm-spend --timeout-ms 900000 --seed
  42` and its own `--output-name`). The runner writes JSON/Markdown only at the end of an
  invocation and has no incremental writes or resume, so per-batch output names were the
  checkpointing mechanic; the batches were merged read-only for the combined analysis. Locked
  model, seed, timeout, prompt text, fixtures and sample size were unchanged.
- **Health-check pause (2026-12-10, 16:31–16:33 local)** during the chg batch: read-only process
  inspection of the still-alive runner and its chg-04/G child, decision to keep waiting rather
  than kill/restart; fully recorded in the D5 section above, no parameter or code changed.
- **D5 session death on the free-usage limit** after the ref batch completed; this continuation
  performed analysis/verification only. No new model run, no provider call, no parameter change,
  no harness/fixture/manifest/runner/test edit during closeout.

### Final state

**COMPLETE — 48/48 planned valid runs** (bug 16, chg 16, ref 16; M 24, G 24; 0 excluded);
39 verified (M 19, G 20), 9 unsuccessful (M 5, G 4); 24 complete pairs; cost reported on 20/24
runs per arm, USD 0 in every reporting run; G not adopted (inconclusive, M kept by default).
Residuals carried over unchanged from D1–D5: blind review and phase times uninstrumented, token
limit open, p95 not emitted, `evals/lib/opencode.mjs` still passes `--standalone` on its separate
adapter path. Changes left uncommitted: `docs/reports/triage-branch-d.md` (this append only),
`evals/ablation-fixtures/manifest.json`, `evals/ablation-fixtures/manifest.mjs`,
`scripts/benchmark/run.mjs`, `test/ablation-fixtures.test.mjs`, `test/benchmark-runner.test.mjs`
(the last five pre-existing from D4/D5). No commit, push, merge or PR.


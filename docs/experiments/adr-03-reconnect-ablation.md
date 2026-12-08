# Protocol: Project reconnect and worker continuity

**Status:** Proposed protocol, not results. Related: [ADR-03](../adr/ADR-03-project-reconnect-and-worker-identity.md) and [spec](../specs/adr-03-project-reconnect.md).

## Phase 0: prove the baseline

Before collecting comparisons, verify the real-client Codex handoff on a disposable fixture. Record the Silka revision, OS, Git roots, fixture IDs, worker and Git acceptance checks. If the baseline cannot complete, report the failing boundary and do not use synthetic results as a latency baseline.

## Experiment A: replace name discovery with direct ID

Compare A (the existing name/origin lookup plus status) with B (direct project ID plus the same status). Start from a closed client with the same already-configured connector profile and known project identity metadata in both arms; give A the name/origin and B the ID. Do not charge an initial registration to just one arm. Record registration/setup separately as a maintenance cost. Run ten matched pairs each in cold-connector and warm-connector conditions on identical disposable fixture state; alternate AB/BA order, with no real inference on either arm.

Measure time from starting the connector or issuing the warm request to the first correct authorized status; also record time to MCP ready separately, round trips, identity errors and explicit failures. Include duplicate-name and unauthorized-root cases as checks, not as valid latency pairs. Confirm no delegation started. Keep the change if B improves the warm paired median by at least 15%, with no wrong identity, unauthorized disclosure, or reduction in coverage; report medians, p95 as descriptive only, per-pair deltas and cold tuning separately. If either arm cannot complete a pair, report missing coverage and do not count that pair as a speed win.

## Experiment B: preserve OpenCode conversation identity

After the read-only adapter and containment checks exist, compare a follow-up resumed by native ID with a fresh OpenCode conversation supplied the same task description and initial result summary. This comparison is about session continuity, not a speed claim against Codex. Keep the same pinned fixture revision, model, tool permissions, acceptance verifier and available time; only context continuity changes. Use two benign tasks, five matched pairs each, and alternate order. Separate the connector/reconnect latency from time between worker start and verifiable answer, recording tokens and tool calls when available.

Strip arm, run and adapter labels before judging the final answers against the frozen fixture key (correctness and whether the requested follow-up was answered); separately check that resumed turns retain native identity, terminal turn state, and the assigned worktree. Require zero duplicate launches or boundary failures, all ten valid paired results, and no loss in verified answers. A latency claim additionally requires at least 15% lower paired median in the relevant timing segment; otherwise record no demonstrated speedup. Include stale and unauthorized cases as deterministic negative checks, outside the timed comparison.

Do not pool Experiments A and B. Freeze pairing, rubric and thresholds before the first run. Record outages and missing results separately, with no substitution of models or cherry-picked retries. Keep runtime identifiers and raw transcripts local; publish only redacted aggregate results and reproducible fixture instructions.

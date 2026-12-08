# ADR-0010: Measuring tokens and quality together, by task, with declared source

- Status: Accepted
- Date: 2026-11-21
- Related decisions: ADR-0002; [F5](../specs/features/F5-context-and-metrics.md)

## Context
Without measurement, any statement of savings is an opinion. In addition, each CLI reports usage differently: Codex in `turn.completed`, OpenCode on `step_finish` and Cursor as a result. Some report nothing.

## Decision
- For each task an event is recorded in `.silka/metrics.jsonl` with:
  - agent, model, input and output tokens;
  - cache tokens if they exist;
  - turns, time, verify result;
  - whether it was approved on the first try;
  - the **source** of each number.
- If a CLI reports no data, it is recorded as `null` with the `"sin dato"` source. **It is never estimated in silence.**
- All optimization (ADR-0002) is accepted only if, on the same set of tasks (repeated real PRs), tokens drop without lowering the approved verify rate.

## Consequences
- (+) The future marker (which agent and model best delivers) is based on real data.
- (−) Measuring adds a little I/O per task; it is negligible next to a task's duration.

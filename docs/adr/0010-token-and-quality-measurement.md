# ADR-0010: Measuring tokens and quality together, by task, with declared source

- Status: Accepted
- Date: 2026-11-21
- Related decisions: ADR-0002; [F5](../specs/features/F5-context-and-metrics.md)

## Context
Without measurement, any statement of savings is an opinion. In addition, each CLI reports the use differently: Codex in `turn.completed`, OpenCode on `step_finish` and Cursor as a result. Some report nothing.

## Decision
- For each task an event is recorded in `.silka/metrics.jsonl` with:
  - agent, model, entry and exit tokens;
  - cache tokens if they exist;
  - turnos, tiempo, resultado de verificaciones;
  - if it was approved at the first time;
  - the **fuente** of each number.
- If a CLI does not report a data, it is recorded as `null` with the `"sin dato"` source. **Never is estimated in silence.**
- All optimization (ADR-0002) is accepted only if, on the same set of tasks (repeated real PRs, the **sin** tokens lower the approved verification rate.

## Consequences
- (+) The future marker (which agent and model best delivers) is based on real data.
- (−) Medir adds a little E/S per task; it is despicable against the duration of a task.

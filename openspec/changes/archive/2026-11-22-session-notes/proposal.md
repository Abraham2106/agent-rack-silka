# Proposal

## Why

Silka notes live in a single file that reached 139 KB and 593 notes; almost all were conflict notices
repeated in each cycle. An agent who called `silka_notes` received ~ 130 thousand characters of noise at once.

## What Changes

- One note file per session (`<config>/notes/<session>.jsonl`) instead of one global.
- `silka_notes` with session returns only that session, paid (by default the last 20 and a summary of the
  No session returns only counts per session, never content.
- The notes are volatile: they are deleted when the session ended and their notes were read, or when their task was closed;
  if the session disappears after a hub restart, expire the notes after 24 hours.
- Conflicts are no longer written as notes: they become a state of the task (an entry per pair of tasks and
  file, which is marked resolved).
- The current global file is migrated and the noise is discarded.

**Out of reach: ** message between agents and file reserves (will be evaluated by the MCP Agent Mail test of
phase 2 of the stabilization plan). If that trial succeeds, this change can be replaced by that
integration.

## Capabilities

### New Capabilities

- `session-notes`: notes per session, pate and volatile, and conflicts as a state of the task.

### Modified Capabilities

(ninguna)

## Impact

- `src/silka/notes.mjs`, `src/silka/state.mjs` (detector de conflictos), `src/silka/bridge.mjs` (`silka_notes`),
  the TUI (brand) and the office tail (failed delivery notices).
- Single migration of the current note file.

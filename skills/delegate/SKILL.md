---
name: delegate
description: Delegate bounded coding work to Codex, OpenCode, or Cursor through the Silka Agent Rack MCP bridge.
---

# Delegate to other agents through Agent Rack

The manager makes decisions and reviews results. Workers implement. Delegation returns the worker's final response rather than its full transcript.

The `agent-rack` MCP is Silka's bridge (`silka bridge`). The hub keeps the session, and `silka ui` shows where it originated. If a tool reports that `SILKA_DEPTH` reached its limit, do not retry: the worker cannot launch another agent.

## When to delegate

- Use an independent worker for a bounded endpoint, component, refactor, test, or fix with a known cause.
- Independent tasks can run in parallel, up to the hub's configured session limit.
- Keep open design decisions and changes you can finish in one or two edits with the manager.

## Choosing a worker

| Agent | Good fit |
|---|---|
| `codex` | Implementation and refactoring; native sandbox support. |
| `cursor` | UI and frontend work, including multi-file changes. |
| `opencode` | Small tasks; `model` can override the configured default. |

## Write a short task prompt

```text
Task: <one or two lines describing the change>
Scope: <files or directories in scope and what to leave untouched>
Deliverable: <what must exist at the end>
Verification: <a command to run, such as npm test -- users>
Finish with what changed, which files you touched, and what verification passed.
```

Let the worker read the code. Pass the repository's absolute path as `workspace`.

## Launch and follow up

- For a short task, use `codex_run`, `cursor_run`, or `opencode_run` and wait for completion.
- For longer or independent work, `agent_session_create` returns a `sessionId`. Use `agent_session_status` when there is a reason to check. If something failed, inspect a short `tail` with `agent_session_logs`.
- Use `agent_session_send` to continue the same conversation. Avoid frequent polling.

## Project state

The shim adds a compact project summary to the prompt. To inspect current information or record a decision:

- `silka_state({workspace})`: branch, HEAD, other agents' changes, active tasks, and recent decisions.
- `silka_changes({workspace, since?})`: changes since an ISO timestamp, defaulting to the last two hours.
- `silka_decide({workspace, text})`: record a decision, including author, time, and session.
- `silka_decisions({workspace, limit})`: list recent decisions.

## Redirect a worker

- `silka_send({sessionId, text})` queues a message for the end of the current turn.
- `silka_send({sessionId, text, now:true})` interrupts and resumes the same conversation. Use it when the current work needs to change immediately; resuming reloads context and uses tokens.
- The bridge records the caller as the author. Preserve any user direction shown by `silka_notes` or `silka_state`, including labels such as `tú → agente` from older records.

## Review and verify

Check `silka_notes` before reviewing. Inspect `git diff --stat` and run the verification command, request read-only review with `agent_review` (`verdict` and `findings`), or use `agent_session_send` to ask the worker for test output. Distinguish a worker's report from checks you confirmed yourself.

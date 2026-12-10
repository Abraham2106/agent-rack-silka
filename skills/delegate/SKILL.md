---
name: delegate
description: Delegate bounded coding work to Codex, OpenCode, or Cursor via Silka.
---

# Delegate via Agent Rack

Manager decides/reviews; workers implement. Keep design calls and one-or-two-edit fixes yourself.

## When

- Bounded endpoint, component, refactor, test, or known-cause fix: delegate; parallel when independent.
- Fit: `codex`: implement/refactor (sandbox). `cursor`: UI/frontend, multi-file. `opencode`: small tasks.

## Task prompt

```text
Task: <change, 1-2 lines>
Scope: <in-scope files; untouched>
Deliverable: <end state>
Verification: <command, e.g. npm test -- users>
Finish: changes, files, verification passed.
```

Let worker read code; don't paste it.

## Launch

Short: run to completion. Longer/independent: start a session; continue same conversation for corrections. Check status/logs only with a reason — avoid frequent polling.

## State/redirects

- Check state/decisions if context matters; record binding decisions.
- Preserve user direction from notes/state, incl. author labels.
- Redirect in place via `silka_send`; interrupt only if work must change now (reloads context, costs tokens).

## Review

Check notes first; inspect `git diff --stat`; verify yourself (read-only `agent_review` if risky). Distinguish worker report from confirmed checks.

# MCP-FIX3-SEQUENCE-SESSIONID — delivery record

Worktree `mcp-notify` (branch `fix/mcp-session-notifications` @ `4504168`), changes
uncommitted. Files: `shims/agent-shim.mjs`, `src/silka/bridge.mjs`,
`test/mcp-session-complete.test.mjs`, `package.json` (timeout guard, below).

## Harness wedge (baseline run, integrator escalation 20:51 local)

- Baseline `npm test` parent PID 41956 (`node --test --import ./test/setup-env.mjs
  "test/*.test.mjs"`, started 16:01:52) wedged on two workers:
  PID 44888 `test/event-driven-wake.test.mjs` — busy spin (+82.5 s kernel CPU in a
  10 s sample pair at ~20:5x, ~4 h 50 m elapsed); PID 42904
  `test/run-store-log.test.mjs` — CPU bit-identical flat at 38.0 s total across
  samples hours apart (parked with open handles). Command lines re-verified
  immediately before termination; hub PID 4228 never touched.
- Disposition: both workers terminated under authorization; parent exited; my
  buffered pipeline emitted no summary. Isolated bounded rerun of the wake file:
  10/10 pass (11.9 s) — consistent with the wave-3 root cause (intermittent wedge
  under full-suite load; note §(j.6) is absent from this worktree's copy of
  `docs/reports/triage-branch-a.md`, which ends at (i.5)).
- Systemic guard: `package.json` test script now carries `--test-timeout=120000`
  (slowest legitimate segments: `run-store-log` T3 200-seed property / T4 12-trial
  SIGKILL with internal 20 s races — 120 s gives ≥6× headroom uncontended while
  bounding any future wedge; CI inherits via `npm test`).
- Baseline (bounded, this head): **869 tests · 868 pass · 1 skipped · 0 fail**.

## Per item (RED critic counterexamples first, then minimal mechanism)

- **F3-1/F3-2 opencode** (`agent-shim.mjs:439` `noteToolFirstSight`, `:589-594`
  pending branch): sequence bumps only on first sight of a call id (dedupe gates
  the bump); pending first sight is the sequence point and counts as a called
  tool via `rememberCall(state, id, '')`. Counting rule stated in code at :424-438.
- **F3-3 cursor** (`agent-shim.mjs` tool_call + block tool_use branches): same
  first-sight gating. Explicit/scanned result events remain final by protocol
  definition — by-design trust, pinned by test + comment (`finishCursor`, ~:668).
- **F3-4 codex** (`agent-shim.mjs:187` `freshCodexSequence`, `:194`
  `noteCodexSequence`, `:225` `codexFinalOutcome`, wiring `:927`/`:996`): held
  final qualifies only if its seq is after the last tool-item seq; otherwise the
  held event text is rewritten to the FIX2 typed incomplete (marker + preserved
  held text + counted tool items, isError per tools>0). Counting rule in code.
  Interpretation note: critic (d) is encoded per the brief's stated mechanism
  (held seq must exceed last tool seq): progress message → command → exit.
- **F3-5 followUpMode** (`bridge.mjs:325` `claudeArgsPinConversation` mirroring
  external `claude.js:36-44`, `:343` `followUpModeForAgent`, `:358`
  `sendToolDescription(agentsOverride)`; `BRIDGE_INSTRUCTIONS` :31): agy_stream
  and conversation-pinned claude classify `none`; pty `live`; codex/unpinned
  claude `resume`; unknown transport `none`. Example-config description verified
  byte-identical to the pre-change construction.
- **F3-6 sessionId gates** (`bridge.mjs:195` `isSessionEnrichableTool`, `:402`
  `withSessionIdsResult`, `:418` `withExecutionSessionIds`, handler `:829`):
  multiple fresh ids → sorted `sessionIds` (singular kept iff exactly one);
  error results surface ids when listing succeeded (ceiling still no-ops on
  errors); `agent_review` included (external `tools/review.js:98` createSession
  on both paths — the fresh-id diff sees it); `silka_execute` mirrors in-band
  execution ids only, never fabricated. List failure ⇒ no ids, as before.

## Verification

- Targeted: mcp-session-complete + shim + send/interrupt, bridge, delegation —
  all green per cycle (final targeted batch 51/51).
- Full bounded `npm test`: **891 tests · 890 pass · 1 skipped · 0 fail**
  (869 baseline + 22 new FIX3 tests; same single POSIX-symlink skip).
- `node --check` clean on all touched JS files.

## Residuals

- Cursor explicit-result trust is by design (pinned; drift must be deliberate).
- List-failure runs surface no session id (never fabricated).
- External `agent-rack` package untouched; hub on port 8987 untouched.

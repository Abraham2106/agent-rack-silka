# Proposal: a common CLI layer for coding agents

This historical proposal describes a delegation layer for Claude Code, Codex, OpenCode, and Cursor. It is not the current Silka CLI contract.

Claude Code delegates a task with one MCP call. An adapter runs the selected agent and verifies the result. Claude Code receives a short report rather than the full transcript.

## 1. CLI interfaces at the time of the proposal

| Agent | Binary | Tested version | Headless command | Machine-readable output | Work directory and permissions |
|---|---|---|---|---|---|
| Codex | `codex` | 0.159.3 | `codex exec "<prompt>"` | `--json` (JSONL), `-o <file>` (last message), `--output-schema <json>` | `-C <dir>`, `-s workspace-write`, `--ephemeral` |
| OpenCode | `opencode` | 1.14.46 | `opencode run "<prompt>"` | `--format json` (events) | `--dir <dir>`, or `opencode serve` with `--attach` for a persistent server |
| Cursor | `cursor-agent` or `agent` | 2026.11.11 | `cursor-agent -p "<prompt>"` | `--output-format json\|stream-json` | `--workspace <dir>`, `-w/--worktree`, `--trust`, `--force` |

All three had a headless interface. The missing piece was a shared layer that made them interchangeable and kept delegation inexpensive.

## 2. Existing projects and the gap

- **agent-mcp-hub** put Codex, Cursor, and OpenCode behind one MCP server but passed prompts through without a delivery or verification contract.
- **codex-as-mcp**, **subcodex-mcp**, **claude-codex-meight**, and **codexmcp** supported Codex only. subcodex also detected stalls.
- **opencode-mcp** used OpenCode's headless server asynchronously. **cursor-delegate-mcp** supported Cursor only.
- **sub-agents-mcp** defined agent profiles in Markdown and supported multiple backends.

The proposed layer combines a short task contract, verification run by the host, and a report that excludes the full transcript.

## 3. Proposed flow

```text
Claude Code ── MCP call ──▶ delegate ── spawns ──▶ agent in its own Git worktree
     ▲                          │
     │                          ├─ waits or detects a stall or timeout
     │                          ├─ runs the verification command
     └─ report (~200 tokens) ───┴─ collects the diff summary and returns JSON
```

`delegate` launches work asynchronously and returns a `job_id`.

```json
{
  "agent": "codex | opencode | cursor | auto",
  "task": "Add pagination to the /users endpoint",
  "scope": "Only src/api/users/*; do not change the database schema",
  "deliver": "Support ?page&limit on the endpoint and add tests",
  "verify": "npm test -- users",
  "workdir": "C:/repo",
  "isolation": "worktree",
  "budget": { "minutes": 20 }
}
```

`wait(job_id, timeout_s)` waits for the report without requiring Claude Code to poll. If something goes wrong, `result(job_id, detail)` returns `summary`, `diff`, or `log_tail` on request.

```json
{
  "status": "ok | failed_verify | timeout | stuck",
  "agent": "codex",
  "branch": "delegate/ab12-paginacion",
  "summary": "Added page and limit parameters with defaults of 1 and 20, validation, and four tests.",
  "files": "3 changed, +142 −8",
  "verify": { "cmd": "npm test -- users", "exit": 0, "tail": "Tests: 12 passed" },
  "duration_s": 312
}
```

The wrapper asks the agent for JSON containing `summary`, `files_touched`, and `notes`. Codex uses `--output-schema` and `-o last.json`. Cursor uses the `result` field of its JSON output. OpenCode uses the final text event. The host records the verification command and actual exit code regardless of what the agent reports.

## 4. Design decisions

1. Use a separate Git worktree on `delegate/<id>` for each job. Agents can work in parallel; Claude Code decides what to merge.
2. Treat the host's verification result as evidence. An agent saying “done” does not establish that tests passed.
3. Stop stalled jobs after a configured period without JSON events and enforce the time budget. Include the final 20 output lines when reporting a stall.
4. Configure permissions per agent. The proposal used `workspace-write` for Codex, a specific agent profile for OpenCode, and Cursor flags only within the isolated worktree. These are historical settings, not current installation instructions.
5. Let `agent: "auto"` use a configurable routing rule, such as Cursor for UI work, Codex for refactors, or OpenCode for lower-cost models.
6. Keep adapters small. Each builds its CLI command and parses the final output without changing the shared contract.

## 5. Proposed stack

- Node.js and TypeScript with `@modelcontextprotocol/sdk`.
- Job state in `~/.delegate/jobs/<id>/`, including the prompt, `stdout.jsonl`, and `report.json` for resumption and audit.
- Example registration: `claude mcp add delegate -- node dist/server.js`.

## 6. Implementation sequence

1. Build `delegate` and `wait` with Codex, a worktree, and a verification command.
2. Add Cursor and OpenCode using the same contract.
3. Add stall detection, time limits, and detailed results.
4. Add automatic routing, parallel delegation, and guidance for writing the task contract.

## 7. Risks

- Each CLI uses its own login and quota. The layer reuses existing authenticated sessions.
- Windows CLI wrappers may need platform-specific invocation. Keep that logic in the adapter.
- Weak verification can produce a misleading pass. Use a command that actually checks the requested change.

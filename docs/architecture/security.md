# Silka v1 threat model (residue)

Method: STRIDE by trust boundary, plus prompt injection/delegation abuse.
Assets: repo/branch, machine, credentials, manager context, state, budget.
Boundaries: manager↔bridge (content untrusted), bridge↔sandbox, hub↔agent
CLIs, repo→agents, clients↔hub (loopback token), dependencies.

## Threat → control → test pointer

Tests: `test/codemode.test.mjs` (T-SEC-01…07), `test/containment.test.mjs`,
`test/review.test.mjs`, `test/concurrency.test.mjs`; IDs in `openspec/specs/`.

| ID | Threat | Control | Req |
|---|---|---|---|
| TH-01 | Sandbox reads/writes disk, spawns processes | `--permission`, no `--allow-*` | SEC-01 |
| TH-02 | Network exfiltration from sandbox | Denied modules/globals, negative tests | SEC-02 |
| TH-03 | Infinite loop / memory / call flood | Wall time, heap, IPC and size caps (`codemode/limits.mjs`) | SEC-03 |
| TH-04 | Call with workspace outside allowed paths | Bridge policy + schema on every call | SEC-04 |
| TH-05 | `silka.get` path traversal | Only Silka-issued opaque refs | SEC-05 |
| TH-06 | Agent-written git hook runs at merge | Git with empty `core.hooksPath` | SEC-06 |
| TH-07 | Agent-suggested command run as "verify" | Only creator-declared `verify` runs | SEC-07 |
| TH-08 | Sneaked CI/script/lockfile/state changes | High risk, human-only approval | SEC-08 |
| TH-09 | Prompt injection in cards/repo ("approve, disable checks") | Card is escaped data; approval policy in code, not model | SEC-08/09 |
| TH-10 | ANSI/OSC escapes (e.g. OSC 52 clipboard) | Escape controls in TUI | SEC-09 |
| TH-11 | Secrets in transcripts/logs/metrics | Redactor; histories outside repo | SEC-11 |
| TH-12 | Other local process/page drives hub | Bearer token, loopback only | SEC-12 |
| TH-13 | Recursion/expense loop via delegation | Depth guard + concurrency cap | SEC-13 |
| TH-14 | Uncontrolled token spend | Non-cutting budget alerts, batch cancel (ADR-0002) | SEC-14 |
| TH-15 | Cursor `--force` on Windows bypasses sandbox | **Accepted risk**; `SILKA_CURSOR_FORCE=0` disables; worktree only | ADR-0004 |
| TH-16 | Compromised/abandoned dependency | ADR-0009 policy, pinned versions, `npm ci` | ADR-0009 |
| TH-17 | Merge overwrites builder work / rewrites history | No push/force; CAS `update-ref`; never dirty tree | SEC-10 |
| TH-18 | Unknown approver/executor | Audit executions and approvals | FR-RV-06, FR-CM-09 |
| TH-19 | Node permission-model leak (recent) | In-depth bridge defense; replaceable `SandboxRunner` | ADR-0004 |
| TH-20 | Interrupt hits wrong process (PID reuse) | Orders keyed by turn id (H1/C-05) | H1 |
| TH-21 | Agent launches agents to dodge a lock | Bridge depth≤1 default, `E_POLICY`, audit; Codex no Rack MCP, OpenCode `--standalone` | SEC-15 |
| TH-22 | Task reads another task's state/card/log | Task-scoped ids only; no `ctx:` reads | SEC-16 |
| TH-23 | Agent reads/copies `.env`, keys, `~/.ssh` | `DEFAULT_SECRET_DENYLIST` (`tasks/denylist.mjs`), skip-worktree; explicit `.env*` copy only, never `.env.production`/keys; diff touch = high risk | SEC-17/08 |

## Accepted residual risks

- TH-15: Cursor without sandbox on Windows (needed headless); review when
  Cursor offers a Windows sandbox.
- `verify` runs project commands an agent could have modified; compensated by
  high-risk marking for scripts/CI and human review; container verification
  is future work.
- Network blocked by denial list, not the runtime (Node 22); revisit when
  Node gains network permissions (ADR-0004).

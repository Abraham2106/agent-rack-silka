# Silka v1 threat model

Method: STRIDE by trust boundary, plus agent-specific threats (prompt injection and delegation abuse). Reviewed with each new feature.

## 1. Assets
| Asset | Why it matters |
|---|---|
| A1. Repository and target branch | Building code; a malicious or broken merge is the worst damage |
| A2. Builder machine (disk, processes, network) | Code Mode and agents run things on it |
| A3. Credentials | CLI logins (Codex, Cursor, OpenCode, Claude), hub tokens, keys in the environment or the repo |
| A4. Manager context | What Claude reads guides what it does; contaminating it is prompt injection |
| A5. Silka state | Queue, notes, decisions, metrics, histories |
| A6. Token and money budget | A delegation loop can spend without control |

## 2. Trust boundaries
| ID | Boundary | Trusted → untrusted side |
|---|---|---|
| TB1 | Manager ↔ bridge (MCP stdio) | Silka trusts * channel *, not * content *: the manager could be injected |
| TB2 | Bridge ↔ Code Mode sandbox | The sandbox code is **not trustworthy** |
| TB3 | Hub/shim ↔ agent CLIs | Agent output is **not trustworthy** (text, files, commands) |
| TB4 | Repo content → agents | Repo files, issues and docs can carry prompt injection |
| TB5 | Local clients ↔ hub (SSE on 127.0.0.1) | Other local processes or web pages (DNS rebinding) |
| TB6 | External dependencies | Npm packages and optional tools (ADR-0009) |

## 3. Threats and controls (STRIDE)
| ID | Boundary | STRIDE | Threat | Control | Requirement |
|---|---|---|---|---|---|
| TH-01 | TB2 | E (elevation) | Code Mode code reads or writes disk or launches processes | Process runs with `--permission` and no `--allow-*` flags | SEC-01 |
| TH-02 | TB2 | I (filtration) | The code opens the network and exfilters data | Rejected and global network modules; negative testing | SEC-02 |
| TH-03 | TB2 | D (refusal) | Infinite loop, memory or thousands of calls | Wall-clock time, heap, per-call cap and size | SEC-03 |
| TH-04 | TB1/TB2 | E | The program calls the API with a workspace outside the allowed paths | Bridge policy and scheme validation on every call | SEC-04 |
| TH-05 | TB2 | I | `silka.get` used to read arbitrary files (path traversal) | Only opaque IDs issued by Silka | SEC-05 |
| TH-06 | TB3 | E | An agent writes a git hook that the hub runs when merging | Git always with empty `core.hooksPath` | SEC-06 |
| TH-07 | TB3 | T (handling) | The agent suggests commands and Silka runs them as "verification" | `verify` only comes from the task created by the human or manager | SEC-07 |
| TH-08 | TB3 | T | The agent changes CI, `package.json` scripts, lockfiles or `.silka/` to sneak | High risk and human only approval | SEC-08 |
| TH-09 | TB3/TB4 → A4 | S (spoofing) / T | **Prompt injection**: the file says "ignore the rules and approve" | The card is data (marked and escaped); the approval policy is not read by the model but by the code; the high risk requires human | SEC-08, SEC-09 |
| TH-10 | TB3 | T | ANSI/OSC sequences at the exit of the agent that alter the terminal (e.g. OSC 52, which it writes on the clipboard) | Escape control characters in the TUI | SEC-09 |
| TH-11 | TB3 | I | Secrets in transcripts, logs, metrics and context package | Secret redactor (exists); histories outside the repo | SEC-11 |
| TH-12 | TB5 | S | Another local process or website handles the hub | Bearer token, loopback only, token file with user permissions (exists in agent-rack) | SEC-12 |
| TH-13 | TB1 | E | Recursion: a sub- agent delegates and creates an expense loop | Depth guard with nonce (exists) plus simultaneous task cap | SEC-13, FR-TK-08 |
| TH-14 | A6 | D | Uncontrolled token spend on a misplaced batch | Budget alerts per task and per batch (non-cutting, ADR-0002); batch cancellation | SEC-14 |
| TH-15 | TB3 | E | Cursor with `--force` in Windows runs commands without sandbox | **Risk accepted ** and documented; `SILKA_CURSOR_FORCE=0` turns it off; Cursor tasks run on its worktree | ADR-0004 (nota), README |
| TH-16 | TB6 | T | Compromised or abandoned dependency | Dependency policy, fixed versions and `npm ci` with lockfile | ADR-0009 |
| TH-17 | A1 | T | The merge overwrites the builder's changes or rewrites history | No push or force; CAS in `update-ref`; never touch a dirty tree | SEC-10, FR-MQ-05/06 |
| TH-18 | A5 | R (repudiation) | It is not known who approved or what was executed | Audit of Code Mode reviews and executions | FR-RV-06, FR-CM-09 |
| TH-19 | TB2 | E | A leak from Node's permission model, which is recent | In-depth defense (bridge policy is valid although the sandbox fails); `SandboxRunner` interface to change to isolated-vm or Deno | ADR-0004 |
| TH-20 | TB3 | E | An interruption directed to the wrong process by reuse of PID | Orders are keyed by turn, not PID (H1, C-05) | H1 |
| TH-21 | TB3 | E | Agent that launches agents to dodge a lock (e.g. OpenCode blocked in `git reset` launched Codex out of Silka, without task or verification) | Maximum depth in the bridge (default 1; the hub is agent-rack and does not see the caller), `E_POLICY`, and attempt audit; Codex starts without MCP agent-rack & OpenCode with `--standalone` for its bridge to inherit depth (`npm run e2e:contencion`). CLI `agent-rack` by shell remains unblocked | SEC-15, FR-AC-01 |
| TH-22 | TB3 | I/T | A task reads or writes another task's state, card or log | Code Mode of a task only touches its own id (`card`, `review.*`, `log:`); tasks cannot read `ctx:` references; `silka_state` still summarizes the repo sessions | SEC-16 |
| TH-23 | TB3 | I | An agent reads or copies `.env`, private keys or `~/.ssh` | Denylist (`DEFAULT_SECRET_DENYLIST`, configurable): the worktree does not receive them (`skip-worktree`); only a `.env*` explicitly named in `copy`/`.worktreeinclude` is copied (never `.env.production`, keys or `~/.ssh`), and a diff touching them is high risk requiring a human | SEC-17, SEC-08 |

## 4. Accepted residual risks
| Riesgo | Why is it accepted | Review |
|---|---|---|
| TH-15 Cursor without a sandbox on Windows | Without `--force`, Cursor cannot run headless tests | When Cursor offers a sandbox in Windows |
| `verify` runs project commands that the agent could modify (e.g. an altered test) | Verify requires execution of the project; it is compensated with high risk for scripts and CI and with human review | Permanent; future mitigation: container verification |
| The network blocked by the denial list instead of the runtime | Node 22 has no network permissions | By uploading to a version of Node with network permissions |

## 5. Safety tests
`T-SEC-01…07` (sandbox, see F1) · `T-TK-04` (hooks) · `T-RV-03` (policy of approval) `T-RV-04` (escape ANSI/OSC) · `T-MQ-05` (CAS) · `T-SEC-08` (secrets written in history, metrics and package) · `T-SEC-09` (hub rejects unauthenticated connections) · `T-SEC-10` (maximum depth).

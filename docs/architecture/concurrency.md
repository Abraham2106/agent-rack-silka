# Concurrency and race conditions

Several Silka processes share state: the hub, each agent turn's shim, each MCP client's bridge, the Code Mode sandbox, the TUI, and the CLI. This document inventories shared resources, covers races found on `silka-roadmap` at `2d91b68` and in the F1–F5 design, and specifies invariants and tests.

## 1. Recursos compartidos
| Recurso | Escritores | Lectores | Mecanismo actual |
|---|---|---|---|
| `~/.config/silka/queue/<session>.json` | CLI, TUI, bridge (enqueue), hub (dispatch) | All | Lock by file + atomic writing |
| `~/.config/silka/notes.jsonl` | CLI, TUI, bridge, despachador | Bridge, TUI | Lock + atomic |
| `~/.config/silka/sessions.json` (origins) | Bridge | TUI, CLI | Lock + atomic |
| `<ws>/.silka/tasks.json` | Shims (turn start and end) | Shims, TUI, bridge | File lock + atomic write |
| `~/.config/silka/transcripts/*.jsonl` | Shim | TUI | Lock + anexado |
| `~/.config/silka/interrupt/<pid>` | TUI, CLI, bridge | Shim (polling) | Atomic, **no lock** |
| Model cache (`models*.json`) | Shims, CLI, TUI | All | Atomic, **no lock** |
| `agent-rack.config.json` | `setup`, `silka models default` | Hub, shim, CLI | Atomic, **no lock** |
| Configs externas (`~/.cursor/mcp.json`, etc.) | `silka connect` | CLI owns | **Escritura directa** |
| agent-rack sessions (Hub memory) | Hub | All via SSE | Single process |
| Git repository (F2–F4) | Agents (worktrees), hub (merge) | All | - (design in § 3) |

## 2. Existing races (found in the code)

| ID | Severity | Where | Race | Scenario | Fix (H1) |
|---|---|---|---|---|---|
| **C-01** | High | `lock.mjs` `withFileLock` | **Stale-lock theft (TOCTOU)** | A and B see the dead owner → A delete the lock → A creates it (`wx`) → B deletes **A's** lock → B creates it → A and B within the critical section at a time | Break the lock by renaming it to a unique name (`rename` is atomic) and verify that the renamed content is that of the dead owner who saw it; if it does not match, return it. Or a lock with * token *: only erases who checks the same token under the rename |
| **C-02** | Medium | `lock.mjs` `writeAtomic` (Windows) | **Window without file** | `rmSync(file)` and then `renameSync(tmp, file)`: during the gap, a reader without the lock sees the missing file and interprets it as an empty state (`readStore` returns empty and the state block leaves without tasks) | In Windows, `fs.renameSync` does replace if the destination is not open; retry the rename without erasing before and, as a last resort, `copyFile` over the destination. Readers treat "absent" as "retry once" |
| **C-03** | Medium | `lock.mjs` `lockHolderDead` | **Reuse of PID** | The owner died and Windows reused his PID in another process: the lock seems alive forever and blocks it until the timeout | Store the PID in the lock **and** the process start time; a live PID with a different start time counts as dead. `mtime` (the owner renews it every second) |
| **C-04** | Low | `models.mjs` | **Lost update** | Two shims both mark different models as unavailable: each reads, modifies and writes, and one loses its mark | Wrap the *read-modify-write* in `withFileLock` |
| **C-05** | Medium | `interrupt.mjs` + shim | **Order to the wrong process** | Orders are indexed by the shim's SID. If the shim has ended and the SID is reused by another shim, the order interrupts another session | Index orders by **turn id** (`task.id` in `.silka`), which is unique; the shim only accepts orders carrying its id |
| **C-06** | Medium | `interrupt.mjs` `shimPidForSession` | **Heuristic** | With two sessions of the same agent in the same workspace, the nearest start is chosen and may interrupt the other | Explicit session ↔ turn link, recorded at session creation (bridge or CLI writes the expected turn id), no heuristics |
| **C-07** | Low | `connect.mjs` | **Non-atomic writes to external configuration** | Cursor reads `mcp.json` during a write and sees incomplete JSON | Atomic writing (temporary + rename) |
| **C-08** | Low | `hub.mjs` `ensureHub` | **Double startup** | Two `silka ui` simultaneously see "no hub" and both launch one; the second fails to take the port | Today acceptable (the port acts as mutex). With F4 the queue owner also uses the fencing token (FR-MQ-01) |

**Verified as correct (no-risk): ** message-queue delivery is *exactly once*. `takeForDelivery` marks `delivering` with the base `turnCount`, and if the turn advanced, the batch is dropped. The dispatcher skips busy sessions, so a `sendInput` that succeeded before a crash is not repeated (QA of the chat, test "nothing is given twice").

## 3. F1–F5 design races and how to avoid them

| ID | Feature | Possible race | How it is avoided |
|---|---|---|---|
| D-01 | F3 | Approving and discarding the same task at once (TUI and manager) | Unique writer of task states (the hub). Actions carry the seen `version`: the second action sees a different version and gets `E_STALE` |
| D-02 | F3 | Approve an old version while the agent re- delivers | Monotonic version per task; approval requires `version == current` |
| D-03 | F4 | Two hubs attempt to merge at once | Owner lease with a monotonically increasing **fencing token**; validate the token before each merge operation |
| D-04 | F4 | Crash mid-merge | Journal: *write-ahead* per step. Idempotent steps. `update-ref` with CAS (expected old value) |
| D-05 | F4 | The builder moves the target branch by hand during merging | The CAS fails and the task returns to the queue to redo the rebase |
| D-06 | F2 | Delete worktree while the agent continues to write | It is only deleted when merging or discarding, and before the session is cancelled and its output is collected (FR-TK-07) |
| D-07 | F2 | Two tasks that depend on it unblock and start together on a HEAD that changed | The unlock takes the base commit **at the time of starting **, under the task lock |
| D-08 | F2 | Two tasks take the same port | Port allocation under lock, with a `.silka/ports.json` record; released only at the end of the task |
| D-09 | F1 | The MCP client disconnects with the pending IPC | Cancel the sandbox; late responses are discarded by execution id; the launched tasks are still alive (FR-CM-06, T-CM-04) |
| D-10 | F1 | `waitAll` with tasks that fail while waiting | The hub resolves each `wait` by state event (not by model polling); a failure is a result, not an exception that aborts the batch |
| D-11 | F5 | Build the context package while another process reads it | The name bears the hash of the commit (immutable); it is written with atomic writing; the reader uses the full file or does not use it |
| D-12 | F5 | Metric products in parallel by several shims | One line per writing, less than 4 KB, with `appendFile` (atomic annex per line in practice) plus a lock if the line could exceed that size |
| D-13 | Interrupt | The interruption arrives just as the turn ends on its own | If the turn is already over, "send now" becomes a normal turn (already specified). The interrupt order is deleted at turn end or at process end. |

## 4. Invariants
| ID | Invariant |
|---|---|
| I-1 | At most one process in each critical section (one lock owner) |
| I-2 | Each queued message is delivered **exactly once** or visibly marked as undelivered |
| I-3 | The target branch only advances to commits that passed `verify` in that same state |
| I-4 | No task is merged twice |
| I-5 | A worktree exists while its session lives |
| I-6 | Any transition of task state is made by the hub and is recorded |
| I-7 | No reading interprets "file absent by an ongoing rename" as "empty state" |

## 5. Concurrency test plan
| ID | Test | Covers |
|---|---|---|
| T-CC-01 | 20 processes break the same stale lock at once; count how many enter the section simultaneously (must be 1) | C-01, I-1 |
| T-CC-02 | A reader loops while a writer replaces the file 1,000 times on Windows; the reader never sees an empty file | C-02, I-7 |
| T-CC-03 | Lock with a simulated reused PID (same PID, another time of start): counts as stale | C-03 |
| T-CC-04 | 10 shims mark different models at the same time: no mark is lost | C-04 |
| T-CC-05 | A stop order for a finished one-turn task does not affect another turn with the same PID | C-05 |
| T-CC-06 | Two sessions of the same agent in the same workspace: the interruption goes to the right session | C-06 |
| T-CC-07 | Injection of failure: kill the hub at each merge step (F4) | D-03, D-04, I-3, I-4 |
| T-CC-08 | Approval and discard at the same time from two clients | D-01, I-6 |
| T-CC-09 | Stress: 5 tasks, random interruptions, queue messages and hub falls; at the end of the check is I-1... I-7 | Todo |

The multiprocess tests are written with `node:test` and actual child processes, without new dependencies.

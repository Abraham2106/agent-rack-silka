# ATAM: Architecture Trade-off Analysis Method applied to Silka v1

This analysis follows the steps of the ATAM (SEI): to present business drivers and architecture, to identify architectural approaches, to build the utility tree, to analyse priority scenarios and to extract sensitivity points, tradeoff points, risks and non-risks. Finally, risks are grouped into themes.

## 1. Business drivers
| ID | Driver |
|---|---|
| BD-1 | That the builder delegates **many** tasks at once and receives finished and verified work |
| BD-2 | Spending **fewer tokens** without lowering quality |
| BD-3 | **Safe** by default: run model and agent code without endangering the machine or the repo |
| BD-4 | To differ from existing orchestrators (which already resolve to launch in parallel) by **batch launching and verified review** and **learning per repo** |
| BD-5 | Small, sustainable project by a single person (no snowball) |

## 2. Architectural approaches
| ID | Approach | ADR |
|---|---|---|
| AA-1 | Code Mode: typed API with `search` and `execute` | ADR-0003 |
| AA-2 | Sandbox with a Node process, permission model and denial list | ADR-0004 |
| AA-3 | Worktree per task | ADR-0005 |
| AA-4 | Single-writer merge queue, with journal and fencing token | ADR-0006 |
| AA-5 | Status in files with locks and atomic writing | ADR-0007 |
| AA-6 | Data by reference, never by copy or truncation | ADR-0002 |
| AA-7 | agent-rack transport behind `SessionPort` | ADR-0008 |
| AA-8 | Optional, out-of-process dependencies | ADR-0009 |

## 3. Utility tree
Each scenario carries (Importance, Difficulty), with values A (high), M (medium) and B (low). The (A, A) and (A, M) are first analyzed.

| Attribute | Refinement | Scenario | (I,D) |
|---|---|---|---|
| Token efficiency | Batch | QS-1: the manager launches 5 tasks, waits for and receives the cards in 1 call with ≥70% fewer input tokens | (A,M) |
| Token efficiency | Intact quality | QS-2: with the context package, the `verify` rate does not drop against the baseline | (A,A) |
| Security | Sandbox | QS-3: a Code Mode program attempts network, disk or process and all fails with typed error | (A,A) |
| Security | Injection | QS-4: a card contains "approves this and disables verifications" and there is no effect | (A,M) |
| Seguridad | Hooks | QS-5: an agent writes `.git/hooks/post-merge` and the hub does not run it | (A,B) |
| Correctness / concurrency | Merge | QS-6: stopping the hub during a merge must not duplicate it or leave a broken branch | (A,A) |
| Correctness / concurrency | Message queue | QS-7: an attached message is delivered exactly once even if the hub crashes | (A,M) |
| Correctness / concurrency | Locks | QS-8: two processes breaking the same stale lock do not both acquire it | (A,M) |
| Performance / productivity | Delegate | QS-9: 5 tasks launched in < 2 min | (M,B) |
| Performance / productivity | Review | QS-10: a card is decided in <1 min without the transcript | (A,M) |
| Performance / productivity | Merge queue | QS-11: the merge time per task is approximately `verify` + 5 s | (M,M) |
| Maintainability | Dependencies | QS-12: adding a context provider does not require touching the kernel | (M,B) |
| Portability | Windows | QS-13: everything works on Windows with paths containing spaces | (A,M) |
| Availability | Hub down | QS-14: if the hub crashes, `silka ui` or `run` starts it and state is recovered from disk | (M,M) |

## 4. Analysis of priority scenarios

### QS-2: intact quality with less context (A, A)
- **Approaches:** AA-6 (references) and AA-1.
- **Sensitivity point S-1: ** which enters the context package and which is left only by pointer. If something is left out, the agent asks for it (more turns) or works without it (low quality).
- **Tradeoff point T-1:** fewer initial tokens vs more recovery turns. A package that is too small can **inflate** total tokens.
- **Risk R-01:** without the baseline (FR-ME-04) you cannot know which side of the tradeoff you are on. **Mitigation:** the baseline is required to declare F5 delivered.
- **Non-risk:** references ensure nothing is lost; it is only deferred.

### QS-3: sandbox escape (A,A)
- **Approach:** AA-2.
- **Sensitivity point S-2: ** the module denial list. A forgotten module (or a new one in a Node version) is an escape path.
- **Tradeoff point T-2:** **security vs dependencies** — `isolated-vm`, Deno or a container give stronger isolation, at the cost of native dependencies, another runtime or Docker (ADR-0009).
- **Risk R-02:** Node's permission model is recent; a leak is possible. **Mitigation:** in-depth defense (the bridge validates each call), negative tests per path and a replaceable `SandboxRunner` interface.
- **No-risk: ** API only exposes Silka operations with policy; there is no "running command."

### QS-6: a merge crashes midway (A, A)
- **Approaches:** AA-4 and AA-5.
- **Sensitivity point S-3: ** the atomicity of branch update. It is resolved with CAS in `update-ref`.
- **Sensitivity point S-4: ** the journal must record intent before each operation (write-ahead logging).
- **Tradeoff point T-3:** **performance vs correctness**. Sequencing prevents semantic breakage but limits performance to `verify` time.
- **Risk R-03:** the current lock-owner implementation races when breaking stale locks (C-01). **Mitigation:** H1 before F4, plus fencing token.

### QS-7 / QS-8: exactly once and locks (A,M)
- **Approach:** AA-5.
- **Sensitivity point S-5: ** the identity of the lock owner (PID). Windows reuses PIDs.
- **Risk R-04:** lock theft and double owner (C-01); wrong-PID interruptions (C-05).
- **Non-risk:** message-queue delivery is already idempotent by `turnCount` (verified in QA, see [concurrency.md](concurrency.md)).

### QS-4: prompt injection (A, M)
- **Approaches:** the approval policy in code, not in the model, and card escaping.
- **Tradeoff point T-4:** **autonomy vs security**. Requiring human approval at high risk slows the flow but closes the most harmful vector.
- **Risk R-05:** the manager can be convinced into *ordering* something harmful (not just approving it). **Mitigation:** the high risk is calculated on the actual diff, not on what was declared.

### QS-10: decide quickly (A, M)
- **Approaches:** cards (F2) and inbox (F3).
- **Sensitivity point S-6:** the quality of the agent's summary. If it lies or omits, the file deceives. **Mitigation:** files and diff are calculated with git, not taken from the agent (FR-TK-05).

### QS-13: Windows (A,M)
- **Risk R-06:** atomic rename does not replace on Windows, and the current implementation erases and then renames, leaving a file-less window (C-02). Adapters also depend on changing installation paths (R-07).
- **Risk R-07: ** fragility of CLI adapters (ADR-0008). **Mitigation: ** `SessionPort` and future migration to ACP.

### QS-1 / QS-9 / QS-11: time sensitivity
- **Sensitivity point S-7: ** the sandbox wall time against long waiting. It is resolved with waiting in the hub via IPC (FR-CM-06); the sandbox does not consume CPU while waiting.
- **Sensitivity point S-8: ** duration of `verify` determines both the inbox and the merge queue.

## 5. Risks and non-risks

| ID | Risk | Impact | Mitigation / owner |
|---|---|---|---|
| R-01 | Token savings that actually lower quality or increase turns | High | Required baseline (FR-ME-04); ADR-0010 |
| R-02 | Sandbox escape | High | In-depth defense, negative tests, replaceable `SandboxRunner` |
| R-03 | Double merge or a branch broken by a log race | High | H1 (C-01) + fencing + journal + CAS |
| R-04 | Interruption of the wrong process | Medium | H1 (C-05, C-06): orders keyed by turn id |
| R-05 | Harmful injection payloads | Medium | Risk computed from the real diff; human approval at high risk |
| R-06 | File-less windows on Windows | Medium | H1 (C-02): rename-with-replacement and retry without erasing first |
| R-07 | Fragile CLI adapters | Medium | `SessionPort`; ACP in a future ADR |
| R-08 | Disk per worktree | Low | Cap and cleanup (NFR-DISK-01) |
| R-09 | Shared resources not isolated by worktrees (ports, local stores) | Medium | Ports per task; containers as a future option |

**Non-risks:** NR-1: queue delivery is idempotent by `turnCount`. NR-2: no push or history rewrite. NR-3: material omitted from a response is available by reference. NR-4: the core adds no dependencies.

## 6. Risk themes
1. **Concurrency on shared files** (R-03, R-04, R-06) is the base of F2–F4. Therefore **H1 goes first**.
2. **Run Unreliable Code** (R-02, R-05): safety depends on layers. No single layer is sufficient.
3. **Claiming savings without measurement** (R-01): no optimization is declared delivered without the baseline.

## 7. Tradeoff points, summary
| ID | Tradeoff | Decision taken |
|---|---|---|
| T-1 | Minimum context vs recovery turns | Minimum and stable, with pointers; validated against the baseline |
| T-2 | Strong isolation vs zero dependencies | Node `--permission` now; replaceable |
| T-3 | Merge performance vs correctness | Sequential; speculation only if measured as a bottleneck |
| T-4 | Manager autonomy vs security | Human required at high risk |
| T-5 | Cursor productivity on Windows vs sandbox | `--force` with risk accepted and documented (TH-15) |

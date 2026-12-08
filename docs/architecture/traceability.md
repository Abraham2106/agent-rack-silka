# Matriz de trazabilidad de Silka v1

Maps each v1 goal to its requirements, design decisions, implementation, tests, and status. Update this document in the same commit that changes a status.

Statuses: `—` not started · `Design` specified · `In progress` under construction · `Verified` tests pass · `Shipped`.

## 1. v1 goals to requirements
| Goal (silka-v1 §5) | Requirements |
|---|---|
| G1. Load 5 tasks in < 2 min with 1 call | FR-CM-02, FR-CM-04, FR-CM-06, FR-TK-01, FR-TK-02, FR-TK-08, NFR-PERF-01 |
| G2. Decide each task card in < 1 min | FR-TK-05, FR-TK-06, FR-RV-01, FR-RV-05, FR-RV-07, NFR-UX-01, NFR-UX-02 |
| G3. < 1 in 5 approved breaks when mixing (and is always detected) | FR-TK-04, FR-MQ-03, FR-MQ-04, NFR-QUA-02 |
| G4. ≥ 70% menos tokens de entrada con Code Mode | FR-CM-01, FR-CM-03, FR-CX-01…05, NFR-TOK-01, NFR-TOK-02 |
| G5. Calidad intacta | FR-ME-01…04, NFR-QUA-01 |
| G6. Sandbox prevents unauthorized access | SEC-01…05 |
| G7. Correction under concurrence | I-1…I-7, FR-MQ-01, FR-MQ-07, FR-RV-02 |

## 2. Requirement → spec → decision / component → test → state
| Requirement | Spec | Decision | Component | Test | Status |
|---|---|---|---|---|---|
| FR-CM-01 search | [code-mode](../../openspec/specs/code-mode/spec.md) | ADR-0003 | Bridge / CodeMode | T-CM-01 | Shipped |
| FR-CM-02 execute | [code-mode](../../openspec/specs/code-mode/spec.md) | ADR-0003, ADR-0004 | Bridge / Sandbox | T-CM-01 | Shipped |
| FR-CM-03 output per reference | [code-mode](../../openspec/specs/code-mode/spec.md) | ADR-0002 | Reference storage | T-CM-03 | Shipped |
| FR-CM-04 API surface | [code-mode](../../openspec/specs/code-mode/spec.md) | ADR-0003 | API `silka` | T-CM-01 | Shipped |
| FR-CM-05 errores tipados | [code-mode](../../openspec/specs/code-mode/spec.md) | ADR-0003 | Bridge | T-SEC-01…07 | Shipped |
| FR-CM-06 wait at the hub | [code-mode](../../openspec/specs/code-mode/spec.md) | ADR-0003 | Hub | T-CM-04 | Shipped (mock hub tested; real hub T-CM-04 pending) |
| FR-CM-07 compatibilidad | [code-mode](../../openspec/specs/code-mode/spec.md) | ADR-0003 | Bridge | `npm test` + smoke regression | Shipped |
| FR-CM-08 API version | [code-mode](../../openspec/specs/code-mode/spec.md) | ADR-0003 | `silka.d.ts` | T-CM-01 | Shipped |
| FR-CM-09 execution audit | [code-mode](../../openspec/specs/code-mode/spec.md) | — | Bridge | T-SEC-08 | Shipped |
| FR-CM-10 wait lastMessage | [code-mode](../../openspec/specs/code-mode/spec.md) | — | CodeMode / wait-result | codemode.test.mjs | Shipped |
| FR-TK-01 worktree per task | [isolated-tasks](../../openspec/specs/isolated-tasks/spec.md) | ADR-0005 | Task Manager | T-TK-01 | Shipped |
| FR-TK-02 task validation | [isolated-tasks](../../openspec/specs/isolated-tasks/spec.md) | — | Task Manager | T-TK-01 | Shipped |
| FR-TK-03 dependencias | [isolated-tasks](../../openspec/specs/isolated-tasks/spec.md) | — | Task Manager | T-TK-02 | Shipped |
| FR-TK-04 verify en el worktree | [isolated-tasks](../../openspec/specs/isolated-tasks/spec.md) | ADR-0005 | Task Manager | T-TK-01 | Shipped |
| FR-TK-05 ficha | [isolated-tasks](../../openspec/specs/isolated-tasks/spec.md) | ADR-0002 | Task Manager | T-RV-05 | Shipped |
| FR-TK-06 riesgo | [isolated-tasks](../../openspec/specs/isolated-tasks/spec.md) | — | Task Manager | T-TK-03 | Shipped |
| FR-TK-07 vida del worktree | [isolated-tasks](../../openspec/specs/isolated-tasks/spec.md) | ADR-0005 | Task Manager | T-TK-05 | Shipped |
| FR-TK-08 tope de simultaneidad | [isolated-tasks](../../openspec/specs/isolated-tasks/spec.md) | — | Task Manager | T-CC-09 | Shipped |
| FR-TK-09 puertos | [isolated-tasks](../../openspec/specs/isolated-tasks/spec.md) | — | Task Manager | T-CC-09 (D-08) | Delivery (simplified free port check) |
| FR-TK-10 fuera de scope | [isolated-tasks](../../openspec/specs/isolated-tasks/spec.md) | — | Task Manager | T-TK-03 | Shipped |
| FR-RL-01…04 confiabilidad | [reliability](../../openspec/specs/reliability/spec.md) | — | Gestor + bandeja | reliability.test.mjs | Shipped |
| FR-RV-01…08 bandeja | [review-inbox](../../openspec/specs/review-inbox/spec.md) | ADR-0006 | Bandeja (hub, TUI) | T-RV-01…05 | Entregado (FR-RV-07 vista TUI pendiente) |
| FR-MQ-01 unique owner and fencing | [merge-queue](../../openspec/specs/merge-queue/spec.md) | ADR-0006, ADR-0007 | Merge queue | T-MQ-03 | Shipped |
| FR-MQ-02…05 steps and failure handling | [merge-queue](../../openspec/specs/merge-queue/spec.md) | ADR-0006 | Merge queue | T-MQ-01, T-MQ-04 | Shipped except manual reordering (FR-MQ-02) |
| FR-MQ-06 no push or history rewrite | [merge-queue](../../openspec/specs/merge-queue/spec.md) | ADR-0006 | Merge queue | Code review + T-MQ-05 | Shipped |
| FR-MQ-07 recovery | [merge-queue](../../openspec/specs/merge-queue/spec.md) | ADR-0006 | Merge queue and journal | T-MQ-02, T-CC-07 | Shipped |
| FR-MQ-08, 09 closure and visibility | [merge-queue](../../openspec/specs/merge-queue/spec.md) | — | Merge queue, TUI | T-MQ-01 | Shipped; TUI view pending |
| FR-IW-01... 05 integration | [integration-waves](../../openspec/specs/integration-waves/spec.md) | — | integration/ | I-WV-01…05 | Shipped |
| FR-CX-01…06 contexto | [context-metrics](../../openspec/specs/context-metrics/spec.md) | ADR-0002, ADR-0009 | Context package | T-CX-01, T-CX-02 | Shipped |
| FR-ME-01... 04 metric | [context-metrics](../../openspec/specs/context-metrics/spec.md) | ADR-0010 | Metric | T-ME-01, T-ME-02 | Delivery (base line with real PRs pending) |
| FR-HC-01... 04 hub reconnection | [hub-connection](../../openspec/specs/hub-connection/spec.md) | — | hub-link | HL-01…08 | Shipped |
| FR-UI-01…04 rendimiento TUI | [tui](../../openspec/specs/tui/spec.md) | — | ui/ | TP-01…04 | Shipped |
| NFR-TOK-01 ≥ 70% | [code-mode](../../openspec/specs/code-mode/spec.md) | ADR-0002, ADR-0003 | Code Mode | T-CM-02 | Estimated ~ 91% (caracteres/4, simulated lot); real T-CM-02 measurement missing |
| NFR-QUA-01 calidad intacta | [context-metrics](../../openspec/specs/context-metrics/spec.md) | ADR-0010 | Metric + base line | T-ME-02 | Design |

## 3. Security controls, threats, and tests
| Control | Amenazas que mitiga | Prueba | Estado |
|---|---|---|---|
| SEC-01 no disk or process access | TH-01 | T-SEC-01, 02, 03 | Shipped (T-SEC-01 through T-SEC-07 pass) |
| SEC-02 no network access | TH-02 | T-SEC-04, 05 | Shipped (T-SEC-01 through T-SEC-07 pass) |
| SEC-03 limits | TH-03 | T-SEC-06, 07 | Shipped (T-SEC-01 through T-SEC-07 pass) |
| SEC-04 policy per call | TH-04, TH-19 | T-CM-01 | Shipped (T-SEC-01 through T-SEC-07 pass) |
| SEC-05 referencias opacas | TH-05 | T-CM-03 | Shipped (T-SEC-01 through T-SEC-07 pass) |
| SEC-06 Git without hooks | TH-06 | T-TK-04 | Shipped (hooks directory outside the repository, cleared on each use; T-TK-04) |
| SEC-07 verify declarado | TH-07 | T-TK-01 | Delivered (explicit evidence) |
| SEC-08 humano en riesgo alto | TH-08, TH-09 | T-RV-03 | Design |
| SEC-09 ficha como dato | TH-09, TH-10 | T-RV-04 | Shipped |
| SEC-10 CAS en update-ref | TH-17 | T-MQ-05 | Design |
| SEC-11 Secret Writing | TH-11 | T-SEC-08 | Partial: implemented for logs and histories |
| SEC-12 hub con token | TH-12 | T-SEC-09 | Entregado (agent-rack) |
| SEC-13 keeps depth | TH-13 | T-SEC-10 | Entregado (fase 3) |
| SEC-14 alertas de presupuesto | TH-14 | — | — |

## 4. Concurrent → correction → test
| Carrera | Corrigendum | Prueba | Estado |
|---|---|---|---|
| C-01 robo de lock rancio | Lock `wx` + same photo (owner and mtime) | T-CC-01 | Shipped |
| C-02 window without file | Rename with undeleted replacement + retried reading | T-CC-02 | Shipped |
| C-03 reuse of PID | Renewed Lock = live; PID + starting time only if expired | T-CC-03 | Shipped |
| C-04 missing cache update | Lock | T-CC-04 | Shipped |
| C-05 PID interruption | Shift-id orders | T-CC-05 | Shipped |
| C-06 session chosen by heuristics | Express link meeting ↔ turn | T-CC-06 | Shipped |
| C-07 external non-atomic configs | Atomic writing | Review | Shipped |
| D-01…D-13 | See concurrency.md §3 | T-CC-07…09, T-MQ-*, T-RV-* | Design |

## 5. Construction and Checkpoints Order
| Paso | Pieza | Departure requirement | Estado |
|---|---|---|---|
| 1 | H1: correcciones de concurrencia | T-CC-01…06 pasan | Delivery (0 crashes in 8 stress runs) |
| 2 | F1: Code Mode | T-CM-*, T-SEC-01…07 pasan; NFR-TOK-01 medido | Delivery (49/49); actual measurement of tokens pending |
| 3 | F2: isolated tasks | T-TK-* pass | Shipped (60/60; end-to-end test with a mock hub) |
| 4 | F3: bandeja | T-RV-* pasan | — |
| 5 | F4: merge queue | T-MQ-* and T-CC-07 pass | — |
| 6 | F5: context and metrics | T-CX- *, T-ME- * pass; base line made (G4, G5) | — |
| 7 | QA end against Section 1 | All seven goals verified | — |

Rule of commitments: one commitment per piece **implementada** (H1, F1... F5), which updates this matrix and the checkpoints table of [README.md](README.md). The documentation is printed in general commitments.

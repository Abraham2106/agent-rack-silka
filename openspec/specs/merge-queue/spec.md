# merge-queue Specification

## Purpose
Single-writer merge queue: integrate the approved in the target branch one task at a time, re- verified on the real state, returning the agent's faults without rewriting history.

## Requirements

### Requirement: FR-MQ-01 Single owner and fencing
The system SHALL allow a single owner of the queue (hub with current lease and increasing fencing token); operations with obsolete token abort.

#### Scenario: Two hubs (T-MQ-03)
- **WHEN** two hubs try to merge at the same time
- **THEN** only the current token completes the merge

### Requirement: FR-MQ-02 FIFO order (manual reordering pending)
The system SHALL order for the moment of approval in FIFO; no one is advanced except for explicit action of the human. **Apending: ** manual reorder of the human

#### Scenario: Secuencia aprobada (T-MQ-01)
- **WHEN** two tasks are approved in order
- **THEN** the queue processes them in that order FIFO

### Requirement: FR-MQ-03 Journaled steps
The system SHALL record in `.silka/merge-journal.jsonl` before and after each step: `silka/<id>`, verify en worktree, fast-forward of the target branch.

#### Scenario: Journal after a crash (T-MQ-02)
- **WHEN** el hub muere entre pasos
- **THEN** when reboot the journal allows to resume without double merging

### Requirement: FR-MQ-04 Failed to repair
The system SHALL send out a conflict of rebase or verify failed to "repairing" the agent with complete error and continue the line with the next task.

#### Scenario: Two tasks that break together (T-MQ-01)
- **WHEN** the second merge fails to verify on the combined state
- **THEN** that task is rerepaired and the target branch is green

### Requirement: FR-MQ-05 Tree of the dirty builder
The system SHALL NOT touch the building tree with uncommitted changes; it updates reference only if the tree is clean, if it does not notice.

#### Scenario: Main sucio (T-MQ-04)
- **WHEN** the target branch has local uncommitted changes
- **THEN** the merge does not touch the tree and is warned

### Requirement: FR-MQ-06 No push or history rewrite
The system SHALL never push, push or rewrite the history of the target branch.

#### Scenario: Ancestros preservados (I-WV-05)
- **WHEN** multiple tasks are merged
- **THEN** the previous SHA of the target branch remain ancestors

### Requirement: FR-MQ-07 Falling Recovery
The system SHALL when you start reading the journal and resume or reverse the partial step with idempotent steps and CAS in `update-ref`.

#### Scenario: Injection of failure (T-MQ-02)
- **WHEN** the hub is killed between steps
- **THEN** no double merge or broken target branch when restart

### Requirement: FR-MQ-08 Merge closure
The system SHALL when merging record metric, remove worktree and branch, and unlock tasks that depended (FR-TK-03).

#### Scenario: Desbloqueo (T-TK-02)
- **WHEN** a dependent task was waiting for the merge
- **THEN** it can start after FR-MQ-08 is satisfied

### Requirement: FR-MQ-09 Visibilidad de cola
The system SHALL presents current position and step in TUI and API (`silka.merge.queue()`, `status(id)`).

#### Scenario: API de cola (T-MQ-01)
- **WHEN** a Code Mode program calls `merge.queue`
- **THEN** is seen the queue and status of each item

### Requirement: NFR-QUA-02 Roturas al mezclar
The system SHALL always detect before updating the branch when a merge breaks; target less than 1 in 5 approved breaks without detection.

#### Scenario: Tail detection (T-MQ-01)
- **WHEN** verify post-rebase falla
- **THEN** the target branch does not receive the broken fast-forward

### Requirement: NFR-REL-01 Crash recovery
The system SHALL ensures that killing the hub at any step does not leave the target branch unchecked or merged twice.

#### Scenario: T-MQ-02
- **WHEN** se interrumpe durante verify o update-ref
- **THEN** recovery leaves a consistent state

### Requirement: NFR-PERF-03 Tail performance
The system SHALL complete each task in approximately the time to verify more overhead and update (< 5 s).

#### Scenario: Typical step (T-MQ-01)
- **WHEN** verify is fast in tests
- **THEN** the queue overhead remains below the threshold

### Requirement: SEC-10 CAS en update-ref
The system SHALL use compare-and-swap when updating the target branch; if the ref changed, abort and retry the cycle.

#### Scenario: Rama movida (T-MQ-05)
- **WHEN** someone moves the target branch by hand during merging
- **THEN** CAS detects change and reattempts
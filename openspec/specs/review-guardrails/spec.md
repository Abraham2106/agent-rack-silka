# review-guardrails Specification

## Purpose

Automatic check-up before the tray: an independent reviewer reads only diff and spec, cannot write and its serious findings increase the risk of the tab.

## Requirements

### Requirement: FR-RG-01 Independent reviewer with a limited scope
The system SHALL launches, when the automatic review is activated, a review session with a different agent
of the implementator whose entry is only the diff and the speed of the task, without access to the conversation of the
implementador.

#### Scenario: Minimum entry (RG-01)
- **WHEN** is revised a tab
- **THEN** the reviewer's prompt contains the diff and the speed of the task and none of the implementator's transcript

#### Scenario: Agente distinto (RG-02)
- **WHEN** Codex was the implementer
- **THEN** the reviewer is launched with another agent

### Requirement: FR-RG-02 Without writing
The system SHALL run the reviewer in read-only mode and MUST check when the worktree did not change;
if it changed, rule out the review and mark it failed.

#### Scenario: Reviewer modifies the worktree (RG-03)
- **WHEN** the reviewer modifies a file from the worktree
- **THEN** review is failed, its findings are discarded and worktree is reported as altered

### Requirement: FR-RG-03 Finding severity
The system SHALL saves the reviewer's findings with severity (`info`, `media` or `grave`), file
and motive, and MAST treat its text as data, never as instruction.

#### Scenario: Findings in the task card (RG-04)
- **WHEN** the reviewer reports two findings
- **THEN** shows them with severity and file on the tray

### Requirement: FR-RG-04 Riesgo alto por hallazgo grave
The system SHALL increases the risk of the tab to high, by evaluating `risk.mjs`, when there is a finding
`grave`. The decision to approve MUST remains of the human.

#### Scenario: Grave sube el riesgo (RG-05)
- **WHEN** a low risk sheet receives a `grave` finding
- **THEN** your risk goes high with the cause "automatic review" and demands human decision

### Requirement: FR-RG-05 Failure without blocking
The system SHALL let the tab pass to the tray, marked "without automatic review," if the reviewer fails or
It takes its time, without concealing the failure.

#### Scenario: Fallen Revisor (RG-06)
- **WHEN** session ends with error
- **THEN** the tab reaches the tray with notice and no findings

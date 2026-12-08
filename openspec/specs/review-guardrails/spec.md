# review-guardrails Specification

## Purpose

Automatic review before the inbox: an independent reviewer reads only diff and spec, cannot write and its serious findings increase the risk of the card.

## Requirements

### Requirement: FR-RG-01 Independent reviewer with a limited scope
The system SHALL launches, when the automatic review is activated, a review session with a different agent
of the implementator whose entry is only the diff and the speed of the task, without access to the conversation of the
implementador.

#### Scenario: Minimum entry (RG-01)
- **WHEN** a card is reviewed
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
and motive, and MUST treat its text as data, never as instruction.

#### Scenario: Findings in the task card (RG-04)
- **WHEN** the reviewer reports two findings
- **THEN** shows them with severity and file on the inbox

### Requirement: FR-RG-04 High risk from a grave finding
The system SHALL increases the risk of the card to high, by evaluating `risk.mjs`, when there is a finding
`grave`. The decision to approve MUST remains of the human.

#### Scenario: Grave raises the risk (RG-05)
- **WHEN** a low-risk card receives a `grave` finding
- **THEN** your risk goes high with the cause "automatic review" and demands human decision

### Requirement: FR-RG-05 Failure without blocking
The system SHALL let the card pass to the inbox, marked "without automatic review," if the reviewer fails or
It takes its time, without concealing the failure.

#### Scenario: Fallen Revisor (RG-06)
- **WHEN** session ends with error
- **THEN** the card reaches the inbox with notice and no findings

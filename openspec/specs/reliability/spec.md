# reliability Specification

## Purpose
The reliability of the task state: transitions depend on evidence that Silka checks (verify, acceptance criteria and bounded repair), never from the agent's text.

## Requirements

### Requirement: FR-RL-01 Task card with separate evidence
The system SHALL put on the card the `evidence` (verify and criteria with command, output code, duration, ref to log) calculated by Silka, and the agent text in `agentSays` escaped without changing the state.

#### Scenario: Agente miente, verify falla (reliability.test.mjs)
- **WHEN** agent declares success but verifies failure
- **THEN** task is not "ready for review"

### Requirement: FR-RL-02 Verify obligatorio o inferido
The system SHALL requires `verify` or infer it from worktree (`package.json`, pytest, charge, go); if it is not indelible, `E_TASK_INVALID` when launching except `allowNoVerify: true`.

#### Scenario: Inferencia npm (reliability.test.mjs)
- **WHEN** the task does not declare verify but there is `package.json` with test script
- **THEN** se infiere verify y `verifySource: "inferido"`

#### Scenario: No inferable verification (reliability.test.mjs)
- **WHEN** no verification is configured and none can be inferred
- **THEN** el lanzamiento falla con `E_TASK_INVALID`

### Requirement: FR-RL-03 Acceptance criteria
The system SHALL support `accept: [...]` with `cmd`, `grep` (pattern, path, optional absent) and `file` in existing worktree without shell and path confined to worktree.

#### Scenario: grep y file en evidence (reliability.test.mjs)
- **WHEN** task declares grep and file criteria
- **THEN** every result appears in `evidence` after verification

#### Scenario: Symlink outside the worktree (reliability.test.mjs)
- **WHEN** an acceptance check points outside the worktree through a symlink
- **THEN** the check fails safely

### Requirement: FR-RL-04 Tied automatic repair
The system SHALL in the face of a failure to verify or test send to the same session the complete error (with ref to the log if it is cut), back to "working," up to `maxRepairs` (default 2) persisted and idempotent after reboot of the hub.

#### Scenario: Maximum repair (reliability.test.mjs)
- **WHEN** Deplete Repair Attempts
- **THEN** the task is "failed verification" in the inbox

#### Scenario: Reinicio hub (reliability.test.mjs)
- **WHEN** the hub is restarted mid-repair
- **THEN** does not duplicate the repair send
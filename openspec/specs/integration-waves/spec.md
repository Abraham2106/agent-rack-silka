# integration-waves Specification

## Purpose
Wave integration: after mixing each wave of dependent tasks, Silka verifies the combination in a clean worktree, identifies culprits and blocks subsequent waves until it passes, without reversing the target branch.

## Requirements

### Requirement: FR-IW-01 Waves in the plan
The system SHALL group plan tasks by level of dependencies (wave 0 without deps, wave n depends on previous) or by `waves` declared by hand; the plan supports `integration: { verify?, accept?, maxRepairs? }`.

#### Scenario: Two waves in sequence (I-WV-01)
- **WHEN** a plan has two waves that pass separately
- **THEN** integration runs when you complete each mixed wave

### Requirement: FR-IW-02 Integration point
The system SHALL run an integration check on the end of the target branch in clean temporary worktree (never the building tree) and delete it at the end; the next wave does not start until it passes.

#### Scenario: Next wave block (I-WV-02)
- **WHEN** integrating a wave fails
- **THEN** the tasks of the next wave are blocked with visible motive

### Requirement: FR-IW-03 Guilty and repair
The system SHALL before failure to look for the first mix of the wave that breaks (linear order in temporary worktrees, idempotent daily), create tied repair task or high risk wave sheet if there is no guilty; never reverse the target branch (FR-MQ-06).

#### Scenario: Culpable identificado (I-WV-02)
- **WHEN** both tasks pass independently but fail when combined
- **THEN** Silka identifies guilty and cola repair for normal flow

#### Scenario: No single culprit (I-WV-03)
- **WHEN** failure is only by combination
- **THEN** enters "failed integration" wave sheet in high-risk tray

### Requirement: FR-IW-04 Visibilidad del plan
The system SHALL display waves, status, integration evidence and blockages via `silka.plan.status(planId)` and `silka plan status <id>`.

#### Scenario: Status of the plan (I-WV-01)
- **WHEN** el manager consulta plan status
- **THEN** sees waves and integration evidence

### Requirement: FR-IW-05 Integration Recovery
The system SHALL resume integration or search for the culprit after the hub restart without repeating work already recorded in the newspaper.

#### Scenario: Reinicio a mitad (I-WV-04)
- **WHEN** the hub restarts during integration
- **THEN** it resumes without duplicating completed steps

#### Scenario: Historia preservada (I-WV-05)
- **WHEN** se completan mezclas e integraciones
- **THEN** the previous SHA of the target branch remain ancestors
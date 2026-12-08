# model-routing Specification

## Purpose

Assignment of models by role and task size, configurable in a versioned file, recording which model each task ran.

## Requirements

### Requirement: FR-MR-01 Versioned routing table
The system SHALL read `.silka/routing.json`, which assigns agent and model by role (`planificar` and `implementar`),
`revisar`) and by size (`chica`, `media` and `grande`.), and SHALL use documented default values if missing.
MUST reject an invalid file with the failing field, without launching the task.

#### Scenario: No file (MR-01)
- **WHEN** `.silka/routing.json` does not exist
- **THEN** are used the default values and the behavior is the current

#### Scenario: Invalid file (MR-02)
- **WHEN** file names an unknown role
- **THEN** the load fails with a message that names the role and no task is launched with that table

### Requirement: FR-MR-02 Resolution order
The system SHALL resolve a task's agent and model in this order: the task's explicit value, the routing-
table rule for its role and size, and finally `defaultAgent` and `defaultModel`.

#### Scenario: Explicit wins (MR-03)
- **WHEN** a task asks for the X model and the table says Y
- **THEN** session is created with X

#### Scenario: By size (MR-04)
- **WHEN** a `chica` size task and `implementar` role does not specify a model
- **THEN** the session uses the model that the table assigns to that pair

### Requirement: FR-MR-03 Registration on the card
The system SHALL save the role, agent, model and rule that has chosen them (`explícito`,
`tabla` or `defecto`).

#### Scenario: Card with model (MR-05)
- **WHEN** a task finishes
- **THEN** the card shows the agent, model and rule used

### Requirement: FR-MR-04 Model not available
The system SHALL skip a model that `models.mjs` marks as not available and use the next one from the rule's
list, recording the fallback on the card. If none of them works, MUST use the default and warn.

#### Scenario: Fall to the next (MR-06)
- **WHEN** the first model of a rule is not available
- **THEN** the second is used and the card records the fallback

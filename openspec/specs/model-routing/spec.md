# model-routing Specification

## Purpose

Rating of models by role and task size, configurable in a versioned file and with record of which model each task ran.

## Requirements

### Requirement: FR-MR-01 Tabla versionada de enrutado
The system SHALL read `.silka/routing.json`, which assigns agent and model by role (`planificar` and `implementar`),
`revisar`) and by size (`chica`, `media` and `grande`.), and SHALL use documented default values if missing.
MAST invalid file to be rejected with the field failing, without launching the task.

#### Scenario: No file (MR-01)
- **WHEN** no existe `.silka/routing.json`
- **THEN** are used the default values and the behavior is the current

#### Scenario: Invalid file (MR-02)
- **WHEN** file names an unknown role
- **THEN** the load fails with a message that names the role and no task is launched with that table

### Requirement: FR-MR-02 Resolution in the order
The system SHALL solve agent and model of a task in this order: explicit value of the task, rule of the
table for its role and size, and finally `defaultAgent` and `defaultModel`.

#### Scenario: Explicit wins (MR-03)
- **WHEN** a task asks for the X model and the table says Y
- **THEN** session is created with X

#### Scenario: By size (MR-04)
- **WHEN** a `chica` size task and `implementar` role does not order model
- **THEN** the session uses the model that the table assigns to that pair

### Requirement: FR-MR-03 Registration on the tab
The system SHALL save the role, agent, model and rule that has chosen them (`explícito`,
`tabla` o `defecto`).

#### Scenario: Fiche with model (MR-05)
- **WHEN** a task finishes
- **THEN** your data sheet shows agent, model and rule used

### Requirement: FR-MR-04 Model not available
The system SHALL jump a model that `models.mjs` marks as not available and use the next one from the list of the
rule, by writing it down on the tab. If none of them serve, MUST use the defect and warn.

#### Scenario: Fall to the next (MR-06)
- **WHEN** the first model of a rule is not available
- **THEN** is used the second and the file says there was a fall

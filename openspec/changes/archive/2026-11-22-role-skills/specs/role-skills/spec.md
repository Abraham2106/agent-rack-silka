## ADDED Requirements

### Requirement: FR-RS-01 Skills as versioned files
The system SHALL leer skills de `.silka/skills/<rol>/<nombre>.md`, con roles `implementador`, `revisor` o
`verificador` and a header with role and reach. A poorly formed skull MAST is ignored with notice without preventing
launch the task.

#### Scenario: Invalid Skill (RS-01)
- **WHEN** a skill does not declare role in its header
- **THEN** is ignored, its route is seen and the task is launched equally

### Requirement: FR-RS-02 Injection by role and range
The system SHALL be the first to place only the skills of the role of the task whose scope coincides with the top of the
size (default 3 KB) and a reference to those that do not fit, reusing the memory selection.

#### Scenario: Only the role and reach (RS-02)
- **WHEN** is in charge of a `implementador` task with `src/silka/ui/` range
- **THEN** the prompt includes skills of that role for the IU and none of `revisor`

#### Scenario: Tope respetado (RS-03)
- **WHEN** the applicable skills exceed the limit
- **THEN** the prompt includes the first to the top and a reference to the rest

### Requirement: FR-RS-03 Listado
The system SHALL offer `silka skills ls` with role, scope and size of each skill, and `--json` for the manager.

#### Scenario: Listar (RS-04)
- **WHEN** there are two valid skills and one invalid
- **THEN** `silka skills ls` shows the two valid and marks the invalid with its cause

### Requirement: FR-RS-04 Only content reading
The system SHALL treat the skills as text: MAST NOT run any of its content or read routes outside of
`.silka/skills/`.

#### Scenario: Path outside the workspace (RS-05)
- **WHEN** the name of a skill tries to leave the folder with `..`
- **THEN** is rejected and the file is not read

# setup Specification

## Purpose

Silka Install and Configurator: Detect the installed agents and prepare the effective config and the MCP bridge without touching the user's global config, in dry- run by default.

## Requirements

### Requirement: FR-ST-01 Detection of agents
The system SHALL to detect with `silka setup` that CLIs agents (codex, opencode, cursor) are installed,
reusing the doctor's detection, and MUST report the missing ones without trying to install them.

#### Scenario: Agente ausente (ST-01)
- **WHEN** cursor is not in the PATH
- **THEN** setup lists it as not installed and does not try to install it

### Requirement: FR-ST-02 Vista previa por defecto
The system SHALL run `silka setup` in `--dry-run` mode by default, showing a diff of each file that
I would change, and MUST NOT write or modify anything in that way.

#### Scenario: No writing (ST-02)
- **WHEN** `silka setup` runs without flags
- **THEN** is printed diff and no file changes

### Requirement: FR-ST-03 explicit and curved application
The system SHALL write only with `--apply`, and only under the Silka config folder. MOST NOT touch the config
agent-rack's global, and not the agents' or the harness.

#### Scenario: Aplicar (ST-03)
- **WHEN** se corre `silka setup --apply`
- **THEN** is written the effective config and bridge under `~/.config/silka/` and does not change any other file

### Requirement: FR-ST-04 Idempotencia
The system SHALL NOT produce changes by repeating `--apply` on a already prepared state, and reporting that there is nothing
por hacer.

#### Scenario: Second execution (ST-04)
- **WHEN** `silka setup --apply` runs twice in a row
- **THEN** the second report "no change" and the files retain their content and date

### Requirement: FR-ST-05 Departure for the manager
The system SHALL accept `--json` and returns detected agents, proposed changes and if applied, without text
adicional.

#### Scenario: JSON (ST-05)
- **WHEN** se corre `silka setup --json`
- **THEN** the output is JSON valid with the three sections

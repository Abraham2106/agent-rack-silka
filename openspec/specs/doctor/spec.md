# doctor Specification

## Purpose

Diagnosis of the Silka environment only: for each point it indicates state, cause and suggested arrangement, without changing anything on its own.

## Requirements

### Requirement: FR-DR-01 Diagnosis per point
The system SHALL offer `silka doctor`, which reviews the environment and returns, for each point, a state (ok, notice or
failure), cause and suggested arrangement. Minimum points: version of Node, agent-rack and its config, folder
worktrees inside `allowedWorkspaces` effective, number of live and if they respond, live brids, CLIs from
agents installed and session, worktrees orphaned, `node_modules` links, search of repos, size of
notes and logos.

#### Scenario: Unallowed worktrees Folder (DR-01)
- **WHEN** the folder of worktrees de Silka is not covered by `allowedWorkspaces`
- **THEN** doctor brand fails, explains that no isolated task can start and suggests the arrangement

#### Scenario: Varios hubs (DR-02)
- **WHEN** there is more than one live hub process
- **THEN** doctor brand fails and list your requests

#### Scenario: Bridge with old code (DR-03)
- **WHEN** a live bridge started before the last change of the Silka code
- **THEN** doctor signs notice and suggests reconnecting the MCP or opening a new session

### Requirement: FR-DR-02 Read-only
The system SHALL make doctor read only: MUST NOT modify files, kill processes or change settings.

#### Scenario: No side effects (DR-04)
- **WHEN** se corre doctor con fallas presentes
- **THEN** no file or process changes

### Requirement: FR-DR-03 Departure for manager
The system SHALL accept `--json` and returns the list of points with status, cause and arrangement, without additional text,
and SHALL end with code other than zero if there is any fault.

#### Scenario: JSON and output code (DR-05)
- **WHEN** runs `silka doctor --json` with a failure
- **THEN** output is JSON valid with the failed point and the output code is not zero

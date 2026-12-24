# agent-containment Specification

## Purpose

Limit what a delegated agent can do outside its task: launch other agents, access other tasks, or read secrets. Audit blocked attempts.

## Requirements

### Requirement: SEC-15 Agents cannot delegate beyond the configured depth
By default, the system SHALL prevent a Silka task session from creating other agent sessions. The agent environment MUST NOT expose the Agent Rack MCP server or CLI. The hub SHALL reject `agent_session_create` from sessions above the configured delegation depth (default: 1).

#### Scenario: A task agent attempts to launch another agent (AC-01)
- **WHEN** a task agent asks to create an agent session at the default limit
- **THEN** creation is rejected with `E_POLICY`, no agent starts, and the attempt is audited

#### Scenario: Configurable depth (AC-02)
- **WHEN** the configuration allows depth 2
- **THEN** a task agent can create one level of child sessions, but those sessions cannot create another level

#### Scenario: A hub with ensemble authority (scripts/e2e-ensemble.mjs)
- **WHEN** a client or a launched worker calls `agent_session_create` directly on a hub started with an authority policy (FR-PR-16)
- **THEN** the hub denies and audits it whatever name or depth the caller declares, and only a credentialed request charged to a grant starts a worker

### Requirement: SEC-16 Each task can see only its own state
The system SHALL limit each agent to its own task state. An agent MUST NOT read or write other tasks' state, review cards, or logs. Only the hub writes task state (I-6).

#### Scenario: A task agent reads another task (AC-03)
- **WHEN** an agent asks for another task's status or review card
- **THEN** it receives `E_POLICY` without access to the contents

### Requirement: SEC-17 Sensitive file denylist
The system SHALL maintain a denylist of sensitive files (by default `.env*` except `.env.example`, plus `~/.ssh/**`, `*.pem`, `*.key`, and `id_*`). These files MUST NOT be copied into the agent's worktree or included in its context. A review card whose diff touches a denied file SHALL be marked high risk and require human approval (SEC-08).

#### Scenario: A secret stays outside the worktree (AC-04)
- **WHEN** Silka creates a task worktree for a repository containing `.env`
- **THEN** the worktree does not contain `.env`, and the context bundle does not include its contents

#### Scenario: A task changes a denied file (AC-05)
- **WHEN** the task diff touches a denied file
- **THEN** the card is marked high risk and cannot be approved by the manager

### Requirement: FR-AC-01 Blocked attempts are visible
The system SHALL audit every attempt blocked by SEC-15, SEC-16, or SEC-17, recording the session, task, action, and time. It SHALL notify the manager.

#### Scenario: Notify the manager (AC-06)
- **WHEN** the system blocks an attempt
- **THEN** the attempt appears in the audit log and the manager receives a notice naming the task and action

## ADDED Requirements

### Requirement: SEC-15 Los agentes no crean agentes
The system SHALL prevent a session launched by Silka for a task from creating other agent sessions.
of the agent MUST NOT to expose the MCP and the CLI of agent-rack, and the Hub SHALL reject `agent_session_create`
order from a task session above the permitted depth (default 1).

#### Scenario: Agente intenta lanzar otro agente (AC-01)
- **WHEN** an agent of a task asks to create an agent session
- **THEN** creation is rejected with `E_POLICY`, no agent starts and the attempt is audited

#### Scenario: Profundidad configurable (AC-02)
- **WHEN** configuration allows depth 2
- **THEN** a task agent can create one session, but that session can no longer create another

### Requirement: SEC-16 Each task sees only its status
The system SHALL limit each agent to the state of its own task.
the fact sheets and the log of other tasks; only the hub writes the state of the tasks (I-6).

#### Scenario: Reading another task's data (AC-03)
- **WHEN** an agent asks for the status or file of another task
- **THEN** receives `E_POLICY` and does not see its content

### Requirement: SEC-17 Secrets Denial List
The system SHALL maintain a list of sensitive files (by default `.env*` except `.env.example`,
`~/.ssh/**`, `*.pem`, `*.key`, `id_*`). Esos archivos MUST NOT copiarse al worktree of the staff member and not included in his / her
context, and a fact sheet whose diff touches SHALL be marked with high risk (human approval, SEC-08).

#### Scenario: Secret outside the worktree (AC-04)
- **WHEN** is created the worktree of a task in a repo with `.env`
- **THEN** worktree does not contain `.env` and the context package does not mention it by content

#### Scenario: Change to a file denied (AC-05)
- **WHEN** the diff of a task touches a file from the list
- **THEN** the file is at high risk and cannot be approved as manager

### Requirement: FR-AC-01 Intentos bloqueados visibles
The system SHALL audible every attempt blocked by SEC-15, SEC-16 or SEC-17 with session, task, action and time; and
SHALL avisar al manager.

#### Scenario: Aviso al manager (AC-06)
- **WHEN** locks an attempt
- **THEN** remains in the audit record and the manager receives a notice with the task and action

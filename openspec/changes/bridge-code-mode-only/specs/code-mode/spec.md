## MODIFIED Requirements

### Requirement: FR-CM-07 Compatibilidad MCP
The system SHALL keep the MCP classic tools without change of **solo behavior in the mode of
bridge compatibility **, which is explicitly activated (`SILKA_BRIDGE_TOOLS=all` or equivalent option
The SHALL bridge will display only the Code Mode tools (FR-CM-11).

#### Scenario: Suite regression
- **WHEN** runs `npm test` in the repository
- **THEN** tests on bridge and Code Mode pass along with the rest of the suite

#### Scenario: Modo de compatibilidad (BC-03)
- **WHEN** el bridge arranca con `SILKA_BRIDGE_TOOLS=all`
- **THEN** exposes the classic tools with the same behavior as before the change

## ADDED Requirements

### Requirement: FR-CM-11 Minimum default area
The system SHALL display by default on the MCP bridge only `silka_search` and `silka_execute`.
MUST tool to appear in the bridge toollist except in the compatibility mode.

#### Scenario: List of default tools (BC-01)
- **WHEN** a client lists bridge tools without special configuration
- **THEN** recibe exactamente `silka_search` y `silka_execute`

#### Scenario: Classic tool requested by name (BC-02)
- **WHEN** in default mode a client calls a classic tool (e.g. `agent_session_create`)
- **THEN** gets an error that explains how to do it with Code Mode or how to activate the compatibility mode

### Requirement: FR-CM-12 Function Parity in API
The system SHALL offer on the Code Mode API (`silka.*`) all the operations that today cover the tools
classic bridge (sessions, sending, notes, status, decisions, review and merging), so that the minimum mode does not
pierda funciones.

#### Scenario: Parity verified (BC-04)
- **WHEN** compares the list of classic tools with `silka.d.ts` methods
- **THEN** each classic tool has an equivalent documented method

### Requirement: NFR-TOK-03 Measured context saving
The system SHALL documents, with `/context` or `claude plugin details`, how much fixed context the bridge occupies in the
default mode against compatibility mode.

#### Scenario: Recorded measurement (BC-05)
- **WHEN** se completa el cambio
- **THEN** is measured before and after the fixed bridge context, with no figures estimated by hand

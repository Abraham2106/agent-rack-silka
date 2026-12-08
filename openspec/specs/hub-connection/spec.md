# hub-connection Specification

## Purpose
Resilient link with the hub: the TUI, el bridge MCP and the commands reconnect after 401, cuts SSE or rebeginnings of the hub without being left in permanent fetch failed or duplicating scriptures.

## Requirements

### Requirement: FR-HC-01 Reconexion with current token
The system SHALL reopen the connection to the hub with the existing token when the hub restarts or the SSE falls; the bridge can lift the hub if it died.

#### Scenario: Hub reiniciado (HL-01)
- **WHEN** first request fails by connection rejected after reboot
- **THEN** the following request reconnects and completes successfully

### Requirement: FR-HC-02 Reattempt policy
The system SHALL retry once only if the request did not reach the hub or was a read; a half-cut writing is not retried to avoid duplicates.

#### Scenario: Escritura cortada (HL-02)
- **WHEN** `sendInput` falla a mitad por reset
- **THEN** is not automatically retried and the error indicates that it is not retried

#### Scenario: Lectura cortada (HL-03)
- **WHEN** `listSessions` fails by reset in reading
- **THEN** is retried in new connection

### Requirement: FR-HC-03 Readable errors
The system SHALL translate network errors (e.g. fetch failed) to messages with code and address when available.

#### Scenario: Mensaje descriptivo (HL-07)
- **WHEN** ocurre ECONNREFUSED
- **THEN** message includes code and host: port

### Requirement: FR-HC-04 Log of office before fallen hub
The system SHALL return a message that did not reach the hub to the dispatch queue instead of permanently marking it as failed.

#### Scenario: callTool lectura vs escritura (HL-04)
- **WHEN** callTool reading fails by network
- **THEN** is retried; when it is cut, no

#### Scenario: Hub inexistente (HL-08)
- **WHEN** no hub is available
- **THEN** clear error without infinite reconnection loop
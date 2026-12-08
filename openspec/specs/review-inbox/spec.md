# review-inbox Specification

## Purpose
Review inbox: the builder decides to deliver quickly by seeing the essential and loading detail by reference only when requested.

## Requirements

### Requirement: FR-RV-01 Inbox Order
The system SHALL list tasks in "review list" and "failed verification," ordered by risk (high, medium, low) and then seniority.

#### Scenario: Listado (T-RV-01)
- **WHEN** several tasks are in the review inbox
- **THEN** el orden respeta riesgo y antigüedad

### Requirement: FR-RV-02 idempotent actions with version
The system SHALL offer to approve, reject with note and discard as idempotent actions with the version number seen; if the task changed, reject with `E_STALE` and refresh the card.

#### Scenario: Double approval (T-RV-01)
- **WHEN** is approved twice the same version
- **THEN** the second is a no-op

#### Scenario: obsolete version (T-RV-02)
- **WHEN** is approved an old version after re- delivery
- **THEN** action fails with `E_STALE`

### Requirement: FR-RV-03 Rejection resume conversation
The system SHALL sends the rejection note to the same agent conversation and returns the task to "working."

#### Scenario: Rechazo con nota (T-RV-05)
- **WHEN** el builder rechaza con nota
- **THEN** the agent receives the note at the same session

### Requirement: FR-RV-04 Approval queues a merge
The system SHALL pass the approved task to the merge queue without merging yet.

#### Scenario: Flujo a cola (T-MQ-01)
- **WHEN** is approved a task
- **THEN** it enters the FIFO queue without merging immediately

### Requirement: FR-RV-05 Detalle por referencia
The system SHALL load diff, log of verification and transcript by reference only on request; the card never includes the complete diff.

#### Scenario: Ficha resumida (T-RV-04)
- **WHEN** is shown on a inbox
- **THEN** the complete diff is not embedded

### Requirement: FR-RV-06 Audit of decisions
The system SHALL record each decision in `.silka/reviews.jsonl` with whom, when, view and action.

#### Scenario: Audited approval (T-RV-01)
- **WHEN** is approved a task
- **THEN** remains a line in reviews.jsonl

### Requirement: FR-RV-07 TUI view of inbox (pending)
The system SHALL en el TUI abrir la bandeja con `r`, aprobar con `a`, rechazar con `x`, descartar con `d` y abrir detalle con enter. **Pendiente:** vista TUI complete not yet delivered.

#### Scenario: API equivalente (T-RV-05)
- **WHEN** the API is used `silka.review.*`
- **THEN** inbox actions work even though the dedicated TUI view remains pending

### Requirement: FR-RV-08 Review API
The system SHALL exponer `silka.review.inbox()`, `approve(id, { version })`, `reject(id, note, { version })` y `discard(id, { version })`.

#### Scenario: Idempotencia API (T-RV-01)
- **WHEN** are invoked the review functions via Code Mode
- **THEN** behavior matches the CLI inbox

### Requirement: NFR-UX-01 Decide without a transcript
The system SHALL allow to decide a card in less than 1 minute without opening the transcript.

#### Scenario: Risk policy (T-RV-03)
- **WHEN** the builder assesses risk in the card
- **THEN** the reviewer can decide without opening the full transcript

### Requirement: NFR-UX-02 Open a large review inbox
The system SHALL opens the inbox with 50 tasks in less than 1 s.

#### Scenario: Fast Listing (T-RV-01)
- **WHEN** is ready for inbox with up to 50 tasks
- **THEN** the response comes in less than 1 s under reference conditions

### Requirement: SEC-08 Humano en riesgo alto
The system SHALL requires human to approve high risk or sensitive files; the manager receives `E_POLICY`.

#### Scenario: Manager bloqueado (T-RV-03)
- **WHEN** el manager intenta aprobar riesgo alto
- **THEN** recibe `E_POLICY`

### Requirement: SEC-09 Ficha como dato
The system SHALL show text from the escaped agent (ANSI/OSC) and marked as said by the agent, without the soak instructions having effect.

#### Scenario: Secuencias de terminal (T-RV-04)
- **WHEN** agent summary contains ANSI or OSC
- **THEN** the UI escapes the sequences rather than executing them
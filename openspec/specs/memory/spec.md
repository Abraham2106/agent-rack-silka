# memory Specification

## Purpose

Persistent memory of decisions, learning and preferences, injected in a narrow way into the tasks according to their scope.

## Requirements

### Requirement: FR-MEM-01 Entries with type
The system SHALL save memory inputs for workspace with type (`decisión`, `aprendizaje` or `preferencia`),
text, scope tags (routes or areas), author, source and date, on the existing decision-making record.

#### Scenario: Agregar un aprendizaje (MEM-01)
- **WHEN** the manager adds a `src/silka/tasks/` label learning
- **THEN** is saved with type, label, author and date, and appears in `silka memory ls`

### Requirement: FR-MEM-02 Injection by range
The system SHALL be the first to charge each task only the current entries whose labels match the
scope of the task, ordered by relevance, with a size cap (default 2 KB). What does not want MUST go
as a reference, not as a text.

#### Scenario: Only relevant entries (MEM-02)
- **WHEN** is in charge of a `src/silka/ui/`-range task
- **THEN** the prompt includes entries labelled for the IU and not those of the merge queue

#### Scenario: Tope respetado (MEM-03)
- **WHEN** relevant inputs exceed the cap
- **THEN** the prompt includes the most relevant to the top and a reference to the rest

### Requirement: FR-MEM-03 Learning from failed task cards
The system SHALL allow a failed file to propose a learning (what failed and why).
remain pending until the human or the manager confirms it; it does not enter into memory alone.

#### Scenario: Proposal pending (MEM-04)
- **WHEN** one task fails for the same cause as the previous one
- **THEN** proposes a learning that is not injected until confirmed

### Requirement: FR-MEM-04 Update validity without deleting records
The system SHALL mark entries as defeated or replaced instead of erasing them; the expired MOST NOT
inyectarse.

#### Scenario: Entrada reemplazada (MEM-05)
- **WHEN** one preference is replaced by another
- **THEN** the old one is marked and no longer injected

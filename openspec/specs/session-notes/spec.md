# session-notes Specification

## Purpose

Notes per session, paid and volatile, with file conflicts saved as a state of the task and not as notes.

## Requirements

### Requirement: FR-SN-01 Notes per session
The system SHALL save the notes of each session in your own file. Write a MUST NOT note to block or read
notes from other meetings.

#### Scenario: Isolation between sessions (SN-01)
- **WHEN** two sessions write notes at once
- **THEN** each is left only in your file and none of them see the other

### Requirement: FR-SN-02 Lectura acotada
The system SHALL return to `silka_notes` with a session of up to 20 notes (the most recent notes) and a summary of the
rest with reference; without SHALL session return only counts per session (total and unread), never content.

#### Scenario: No session (SN-02)
- **WHEN** is called `silka_notes` without a session.
- **THEN** the answer lists sessions with counts and does not include note texts

#### Scenario: Muchas notas (SN-03)
- **WHEN** one session has 100 notes
- **THEN** the answer returns the 20 most recent and "80 more" with reference

### Requirement: FR-SN-03 Volatiles
The system SHALL delete the note file from a session when the session ended and its notes were read, or when
its task was merged or discarded; if the session is missing from the hub, expire the notes after 24 hours.

#### Scenario: Closed and read session (SN-04)
- **WHEN** session ends and the manager read his notes
- **THEN** your note file is deleted

#### Scenario: Missing session (SN-05)
- **WHEN** the hub restarts and the session no longer exists
- **THEN** its file is deleted after 24 hours even if it has unread notes

### Requirement: FR-SN-04 Conflicts as a State
The system SHALL record a conflict (two tasks that touch the same file) as a state of the tasks, a
only times per pair of tasks and file, and mark it solved when it stops giving. MOST NOT write it as a note in
every review.

#### Scenario: Unrepeated conflict (SN-06)
- **WHEN** the detector sees the same conflict in ten consecutive cycles
- **THEN** there is only one conflict entry and no new note

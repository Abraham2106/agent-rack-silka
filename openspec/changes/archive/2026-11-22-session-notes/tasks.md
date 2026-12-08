# Tasks

## 1. Storage per session

- [x] 1.1 Sessional note file in `src/silka/notes.mjs` and check with a two-session concurrent writing test (SN-01)
- [x] 1.2 Single migration of the global file: to split by session and rule out repeated conflicts and non-existing sessions; to verify with a copy of the current file

## 2. Lectura

- [x] 2.1 `silka_notes` with 20 top and reference to the rest, and without session only count; check with tests (SN-02, SN-03)

## 3. Volatilidad

- [x] 3.1 Delete when closing and reading, when the task is closed, and at 24 h if the session disappears; verify with evidence (SN-04, SN-05)

## 4. Conflicts as a state

- [x] 4.1 The conflict detector keeps unrepeated or written notes, and checks with ten cycles in a row (SN-06)
- [x] 4.2 The TUI shows the knot from that state and verifies with a sight test

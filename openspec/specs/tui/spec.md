# tui Specification

## Purpose
TUI Silka interface: quick start, smooth keyboard input, workspace scanning without blocking the main thread and optional animations respecting accessibility.

## Requirements

### Requirement: FR-UI-01 Production in the TUI process
The system SHALL run `silka ui` with `NODE_ENV=production` only in its process and remove that variable via `harnessFreeEnv` before passing around to agents in the hub.

#### Scenario: Entorno a agentes (TP-01)
- **WHEN** the TUI sets NODE_ENV for React
- **THEN** `harnessFreeEnv` does not send NODE_ENV from the TUI to the agents but retains the user's

### Requirement: FR-UI-02 Escaneo en worker
The system SHALL read workspace Git state in a worker (`workspace-worker`, `scanner`) at a controlled interval, cache within each scan, and poll sessions roughly every 0.5 seconds without blocking keyboard input.

#### Scenario: Espaciado de escaneo (TP-02)
- **WHEN** no state changes within the interval
- **THEN** does not repeat the complete git scan

#### Scenario: Worker does not block (TP-04)
- **WHEN** corre el escaneo en background
- **THEN** el hilo principal sigue respondiendo al teclado

### Requirement: FR-UI-03 Instant load
The system SHALL show load splash immediately while Ink/React and connection to the hub load in parallel; first on-screen content < 1 s under measured conditions (scripts/tui-timing.mjs).

#### Scenario: Update and repainted (TP-03)
- **WHEN** the scanner returns results
- **THEN** the TUI warns to repaint with board data

### Requirement: FR-UI-04 Animaciones opcionales
The system SHALL animates logo, spinners and session completion only when there is movement; respect `NO_COLOR` and `SILKA_NO_ANIM`; increase maxFps to 30 when active animations.

#### Scenario: Mediana de tecla (scripts/tui-timing.mjs)
- **WHEN** is measured key echo in real pty
- **THEN** the median remains below 200 ms after optimisations (target ~ 65 ms in Windows reference)
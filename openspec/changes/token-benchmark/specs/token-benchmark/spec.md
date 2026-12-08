## ADDED Requirements

### Requirement: FR-TB-01 Two roads with the same tasks
The system SHALL run a fixed set of N tasks (N ≥ 3, defined in a versioned file) by two
caminos: el manager resolviéndolas solo y el manager delegándolas con Silka mediante Code Mode. Ambos caminos MUST
start from the same commit and use the same task instructions.

#### Scenario: Mismo punto de partida (TB-01)
- **WHEN** se corre el benchmark
- **THEN** the two roads start from the same commit and the same task file, and the report records both

### Requirement: FR-TB-02 Tokens reales del proveedor
The system SHALL measures the input and output tokens of the manager with the use reported by the supplier.
use character estimates; if a road does not report use, SHALL mark it as "no data" and do not calculate
ahorro.

#### Scenario: Missing provider data (TB-02)
- **WHEN** a road does not report tokens
- **THEN** report shows "no data" for that path and shows no savings percentage

### Requirement: FR-TB-03 Quality with the same rod
The system SHALL measures on both roads: check the first, number of repairs, breakages when mixing and
Out-of-reach files. A saving of tokens with worse MUST quality show as such, not as an improvement.

#### Scenario: Ahorro con peor calidad (TB-03)
- **WHEN** the way with Silka spends less tokens but has more breakages when mixing
- **THEN** report shows two figures together and does not declare net improvement

### Requirement: NFR-TOK-01 Meta de ahorro medida
The system SHALL report if the v1 goal is met: at least 70% less tokens input of the manager with Code
Way-front mode without Silka, with equal or better quality.

#### Scenario: Meta evaluada (TB-04)
- **WHEN** ends a run with data from both roads
- **THEN** report says "meets" or "does not meet" the 70% target with the measured percentage

### Requirement: FR-TB-04 Informe reproducible
The system SHALL save every run in `docs/benchmarks/` with date, commit, used models, table
and the limits of the measurement.

#### Scenario: Informe guardado (TB-05)
- **WHEN** termina una corrida
- **THEN** has a new report in `docs/benchmarks/` with commitment, models and table

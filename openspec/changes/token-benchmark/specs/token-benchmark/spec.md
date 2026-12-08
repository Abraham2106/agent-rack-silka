## ADDED Requirements

### Requirement: FR-TB-01 Two paths with the same tasks
The system SHALL run a fixed set of N tasks (N ≥ 3, defined in a versioned file) by two
paths: the manager solving them solo and the manager delegating them with Silka via Code Mode. Both paths MUST
start from the same commit and use the same task instructions.

#### Scenario: Same starting point (TB-01)
- **WHEN** the benchmark runs
- **THEN** the two paths start from the same commit and the same task file, and the report records both

### Requirement: FR-TB-02 Real provider tokens
The system SHALL measures the input and output tokens of the manager with the usage reported by the provider.
use character estimates; if a path does not report usage, SHALL mark it as "no data" ('sin dato') and not calculate
savings.

#### Scenario: Missing provider data (TB-02)
- **WHEN** a path does not report tokens
- **THEN** report shows "no data" for that path and shows no savings percentage

### Requirement: FR-TB-03 Quality with the same yardstick
The system SHALL measures on both paths: first-pass verify, number of repairs, merge breakage and
Out-of-scope files. A saving of tokens with worse MUST quality show as such, not as an improvement.

#### Scenario: Savings with worse quality (TB-03)
- **WHEN** the Silka path spends fewer tokens but has more merge breakage
- **THEN** report shows two figures together and does not declare net improvement

### Requirement: NFR-TOK-01 Measured savings target
The system SHALL report if the v1 goal is met: at least 70% fewer manager input tokens with Code Mode than
the standalone path, with equal or better quality.

#### Scenario: Target evaluated (TB-04)
- **WHEN** a run ends with data from both paths
- **THEN** report says "meets" or "does not meet" the 70% target with the measured percentage

### Requirement: FR-TB-04 Reproducible report
The system SHALL save every run in `docs/benchmarks/` with date, commit, used models, table
and the limits of the measurement.

#### Scenario: Report saved (TB-05)
- **WHEN** a run finishes
- **THEN** has a new report in `docs/benchmarks/` with commit, models and table

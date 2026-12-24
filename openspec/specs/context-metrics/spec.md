# context-metrics Specification

> **Status: WITHDRAWN (context assembly) — superseded by commit `e515c22`.**
> `FR-CX-01`, `FR-CX-02`, `FR-CX-03`, `FR-CX-05` and `FR-CX-06` below are withdrawn
> historical record, not normative SHALL requirements: commit `e515c22` deleted the
> eight dead context modules (`assemble`, `budget`, `conventions`, `pointers`,
> `providers`, `repo-package`, `structure`, `verify-commands`) — see
> `docs/reports/triage-branch-c.md`. The Purpose line's context-package description
> and the requirement text below are kept intact as historical record only.
> `FR-CX-04` is likewise withdrawn as written (recovery of context-assembly
> material); its narrowed survivor is recovery by reference for `ctx:` refs via
> `silka.get`. `NFR-TOK-02` (stable-prefix cache tracking) and `NFR-QUA-01`
> (quality with the context package) are withdrawn as written for the same reason:
> they track and depend on the deleted stable prefix and context package.
> Kept live: `src/silka/context/ref-store.mjs` and `src/silka/context/paths.mjs`
> serve `silka.get` `ctx:` refs through Code Mode `api-dispatch`; `SEC-05` opaque
> references survive for those refs, and `FR-ME-01` through `FR-ME-04` plus the
> metrics half of `SEC-11` remain in force.

## Purpose
Context by reference and metric by task: each agent starts with exact, stable and cacheable context; each task leaves measurable data for tokens, quality and base line.

## Requirements

### Requirement: FR-CX-01 Paquete de repo cacheado
The system SHALL build a base commit-by-base repo package, cached in `.silka/context/<sha>.md`, with structure, conventions, verify commands and status block.

#### Scenario: Mismo commit (T-CX-01)
- **WHEN** two tasks use the same base commit
- **THEN** comparten el mismo paquete (mismo hash) y orden

### Requirement: FR-CX-02 Stable Context Order
The system SHALL assemble in fixed order: repo package → conventions → state → ordered, no time marks on the stable part.

#### Scenario: Order and cache (T-CX-01)
- **WHEN** is the context of two tasks
- **THEN** the stable prefix is identical in order and content

### Requirement: FR-CX-03 Punteros en el encargo
The system SHALL include in the order pointers to files and symbols according to `scope`, with path and reason, not the full content.

#### Scenario: Assembled context (T-CX-01)
- **WHEN** launches a task with defined scope
- **THEN** the order ends with pointers, not whole blobs

### Requirement: FR-CX-04 Recovery by reference
The system SHALL allow to recover by `silka.get(ref)` everything not copied to the context, complete and without loss.

#### Scenario: Referencia out (T-CM-03)
- **WHEN** a large output is referred to
- **THEN** `silka.get` returns the full content

### Requirement: FR-CX-05 Presupuesto del paquete
The system SHALL omit lower priority entire sections if the package exceeds budget, with pointer to the full version, without cutting to half section.

#### Scenario: Sobre presupuesto (T-CX-02)
- **WHEN** el paquete excede el presupuesto
- **THEN** missing whole sections and there is a pointer to the full version

### Requirement: FR-CX-06 Proveedores opcionales
The system SHALL connect context provider (e.g. Graphify) behind `ContextProvider` and allows them to be turned off.

#### Scenario: Context assembly without a provider
- **WHEN** no provider is active
- **THEN** context is only armed with local package

### Requirement: FR-ME-01 Registration per task
The system SHALL attach by task to `.silka/metrics.jsonl` id, agent, model, tokens, turns, duration, verify, first-try approval, merge breakage, interruptions and source of each number.

#### Scenario: Extensive source (T-ME-01)
- **WHEN** data is not reported by CLI
- **THEN** the value remains `null` with the source label `sin dato`

### Requirement: FR-ME-02 No silent estimate
The system SHALL never estimar en silencio un dato faltante (ADR-0010).

#### Scenario: Null con fuente (T-ME-01)
- **WHEN** missing a field in the agent's report
- **THEN** the JSONL records null and the corresponding source

### Requirement: FR-ME-03 Agregados por agente
The system SHALL expose `silka.agents.stats(agent?, model?)` and the TUI `m` view: first-try success, median tokens and median time.

#### Scenario: Stats API (test/codemode.test.mjs)
- **WHEN** se consulta `agents.stats`
- **THEN** returns unimplemented aggregates without error

### Requirement: FR-ME-04 Base line
The system SHALL offer base line procedure: N PRs real with and without Code Mode and context package, comparing tokens and check rate. The command SHALL use recorded metrics only: a side that was not measured is `null`, and without metrics it prints no table (ADR-0010).

#### Scenario: Tabla comparable (T-ME-02)
- **WHEN** runs the procedure on 5 PRs
- **THEN** produces comparable tokens table and check rate

#### Scenario: No invented numbers (metrics.test.mjs)
- **WHEN** `silka metrics baseline` runs without metrics, and again with deliveries recorded only with context
- **THEN** it first says there are none, and then lists those deliveries with the other side and the savings as `null`

### Requirement: NFR-TOK-02 Prefix cache
The system SHALL record when the provider reports the correct cache of the stable prefix as the FR-CX-02 tracking metric.

#### Scenario: Cache record (T-CX-01)
- **WHEN** the provider reports cache hit
- **THEN** the metric is recorded if the provider supports it

### Requirement: NFR-QUA-01 Calidad intacta (contexto)
The system SHALL keep the approved check rate without lowering in front of the base line when using the context package.

#### Scenario: Base line (T-ME-02)
- **WHEN** is compared with and without package on the base line
- **THEN** the check rate does not worsen

### Requirement: SEC-11 in package and metric
The system SHALL redact secrets from repository context packages and metrics before writing them.

#### Scenario: Convenciones citadas (T-CX-01)
- **WHEN** is generated the package
- **THEN** conventions are quoted from the repo, not invented

### Requirement: SEC-05 opaque references in context
The system SHALL resolve only opaque ids issued by Silka, without arbitrary paths in context references.

#### Scenario: Puntero a completo (T-CX-02)
- **WHEN** is omitted one section per budget
- **THEN** the pointer uses id opaque Silka, not a user path
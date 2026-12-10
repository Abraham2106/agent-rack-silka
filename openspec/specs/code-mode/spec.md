# code-mode Specification

## Purpose
Batch delegation via Code Mode: the manager launches, waits for and filters the work of N agents in a single call and through `silka_search` and `silka_execute`, with typed API, isolated sandbox and outputs by reference.

Limits, API surface, error codes, and version live in code (`codemode/limits.mjs`, `silka.d.ts`, `errors.mjs`, `version.mjs`), not enumerated here.

## Requirements

### Requirement: FR-CM-01 Bounded API discovery
The system SHALL return only relevant `silka.d.ts` fragments, bounded by `SEARCH_MAX_BYTES` in `limits.mjs`.

#### Scenario: Fragments and version (T-CM-01)
- **WHEN** the manager invokes `silka_search(query)`
- **THEN** the answer includes the API half version and fragments within the search bound

### Requirement: FR-CM-02 Sandbox execution
The system SHALL run the manager program on the sandbox (ADR-0004) and returns its serialized return value to JSON.

#### Scenario: Lote con launch (T-CM-01)
- **WHEN** `silka_execute` launches several tasks in a single program
- **THEN** each task is recorded and the result JSON reflects the dumped cards or errors

### Requirement: FR-CM-03 Output by reference
The system SHALL store full output above `OUTPUT_INLINE_MAX_BYTES` (`limits.mjs`) and return `{ref:"out:<id>",bytes,preview}`; it SHALL NOT truncate without a reference.

#### Scenario: identical recovery (T-CM-03)
- **WHEN** output exceeds the inline bound in `limits.mjs`
- **THEN** `silka.get(ref)` recovers the complete output identical to the stored content

### Requirement: FR-CM-04 API surface
The system SHALL expose exactly the typed surface in `codemode/silka.d.ts`.

#### Scenario: Cola expuesta (merge.queue en lote)
- **WHEN** program in Code Mode `merge.queue` query
- **THEN** gets the queue and state without additional MCP tools

### Requirement: FR-CM-05 Full and tipped errors
The system SHALL return errors with message, code line, and a typed code (`SilkaErrorCode`, `errors.mjs`) when applicable.

#### Scenario: Module denied (T-SEC-04)
- **WHEN** code imports `net` into the sandbox
- **THEN** fails with `E_POLICY` indicating unallowed module

### Requirement: FR-CM-06 Long waiting in the hub
The system SHALL resolve `wait` and `waitAll` in the hub; the sandbox only awaits the response by IPC without consuming CPU in active waiting.

#### Scenario: MCP Disconnection (T-CM-04)
- **WHEN** client MCP disconnected mid-run
- **THEN** the sandbox ends and the released tasks are still alive in the hub

### Requirement: FR-CM-07 Compatibilidad MCP
The system SHALL keep current MCP tools without behavior changes for existing customers.

#### Scenario: Suite regression
- **WHEN** runs `npm test` in the repository
- **THEN** tests on bridge and Code Mode pass along with the rest of the suite

### Requirement: FR-CM-08 silka.d.ts version
The system SHALL version `silka.d.ts` by SemVer (`version.mjs`) and report it in each `silka_search` response.

#### Scenario: Search version
- **WHEN** `silka_search` is invoked
- **THEN** response includes the current version of the typed API

### Requirement: FR-CM-09 Audit of executions
The system SHALL audit each execution (ID, author, duration, IPC calls, and bytes returned), redacting any secrets in the code.

#### Scenario: IPC limit (T-SEC-07)
- **WHEN** the IPC call limit in `limits.mjs` is exceeded
- **THEN** execution fails with `E_LIMIT` and is traceable in audit

### Requirement: FR-CM-10 Result of wait with last message of the turn
The system SHALL devolver en `wait` y `waitAll` el `lastMessage` the most recent turn, the number of `turn`, y `noText: true` when the turn ended without text.

#### Scenario: Turno reanudado tras send (test/codemode.test.mjs)
- **WHEN** the manager waits after a `silka.send` in the same session
- **THEN** `lastMessage` corresponds only to the current turn, not to an earlier or unduly empty

### Requirement: NFR-TOK-01 Ahorro de tokens del manager
The system SHALL achieve at least 70% less tokens input from the manager than the current MCP tools in the 5-task batch scenario (launch, wait and cards).

#### Scenario: Simulated measurement (T-CM-02)
- **WHEN** compares a 5-task batch in Code Mode to MCP in the same simulation
- **THEN** el ahorro estimado es ≥ 70 %

### Requirement: NFR-PERF-01 Encargo en lote
The system SHALL launch 5 tasks in less than 2 minutes from the order call.

#### Scenario: Lote con hub falso
- **WHEN** runs a batch of five launches via `silka_execute`
- **THEN** complete operation within the 2 min threshold in the reference machine

### Requirement: NFR-PERF-02 Arranque del sandbox
The system SHALL start the sandbox in less than 300 ms on the reference machine.

#### Scenario: Measured cold start
- **WHEN** is invoked the first execution after cold start
- **THEN** time to ready sandbox is < 300 ms

### Requirement: NFR-QUA-01 Intact quality (Code Mode)
The system SHALL maintain the approved verification rate without getting worse against the base line when using Code Mode.

#### Scenario: Verify parity (T-ME-02)
- **WHEN** compares the `verify` rate in line with and without Code Mode
- **THEN** approved rate does not lower against base line

### Requirement: SEC-01 Sandbox without file or process access
The system SHALL deny file and process system permissions to the sandbox (`--permission` without `--allow-*`).

#### Scenario: Disk reading (T-SEC-01)
- **WHEN** the code tries to read the disk
- **THEN** execution fails with expected policy error

#### Scenario: Disk writing (T-SEC-02)
- **WHEN** the code tries to write on disk
- **THEN** execution fails with expected policy error

#### Scenario: child_process (T-SEC-03)
- **WHEN** the code tries to launch a subprocess
- **THEN** execution fails with expected policy error

### Requirement: SEC-02 No network on the sandbox
The system SHALL deny network and execution modules by resolution hook and remove global network.

#### Scenario: net and http (T-SEC-04)
- **WHEN** code uses `net` or `http`
- **THEN** execution fails with policy error

#### Scenario: fetch (T-SEC-05)
- **WHEN** code uses `fetch`
- **THEN** execution fails with policy error

#### Scenario: vm and inspector (T-SEC-06)
- **WHEN** load code `vm` or `inspector`
- **THEN** execution fails with policy error

### Requirement: SEC-03 Limits by execution
The system SHALL apply the `limits.mjs` execution limits; exceeding one SHALL fail with `E_LIMIT`.

#### Scenario: Heap and IPC calls (T-SEC-07)
- **WHEN** is exceeded by the heap or call count IPC
- **THEN** execution ends with `E_LIMIT` indicating the limit reached

### Requirement: SEC-04 Per-call IPC policy
The system SHALL validate each IPC call with bridge policy and scheme (`allowedWorkspaces`, depth, white list).

#### Scenario: valid batch (T-CM-01)
- **WHEN** the program's IPC calls respect workspace and depth
- **THEN** the bridge accepts and runs

### Requirement: SEC-05 Opaque references
The system SHALL resolve in `silka.get(ref)` only references issued by Silka; it does not accept arbitrary paths.

#### Scenario: Large output (T-CM-03)
- **WHEN** is recovered a `out:` reference issued by Silka
- **THEN** full content is returned without access to system paths

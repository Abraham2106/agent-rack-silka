# isolated-tasks Specification

## Purpose
Isolated tasks in git worktree: each delegation works in its branch and directory, Silka verifies at the end of the turn and delivers a decidable card without opening the transcript.

## Requirements

### Requirement: FR-TK-01 Worktree per task
The system SHALL create the `silka/<id>` branch from the base commit and the worktree **outside the repo**, at `<silka-data>/wt/<repo>-<hash>/<id>`, when launching; the agent session uses that work directory. Before you start the agent, The system SHALL run the setup of the worktree (by default it links `node_modules` if the lockfile matches the main repo's; otherwise it installs) and keep its evidence; if it fails, the task does not start and remains in `verificacion_fallida`.

#### Scenario: Worktree outside the repository (WG-01)
- **WHEN** is created the worktree of a task
- **THEN** your path is not under the main repo

#### Scenario: Setup before the agent (WG-05, WG-06)
- **WHEN** starts the agent session
- **THEN** the setup already ran and is in evidence; if it failed, the agent does not start

#### Scenario: Three tasks running in parallel (T-TK-01)
- **WHEN** three tasks are launched in the same repository
- **THEN** each card lists only your task files without merging changes

### Requirement: FR-TK-02 Validation of the task model
The system SHALL rechazar con `E_TASK_INVALID` before creating resources if a mandatory model field is missing (`title`, `scope`, `deliver`, `verify`).

#### Scenario: Valid launch (T-TK-01)
- **WHEN** task meets § 2 model
- **THEN** are created worktree and session without error

### Requirement: FR-TK-03 Task dependencies
The system SHALL NOT start a task with `dependsOn` until all its dependencies are merged; if a unit is discarded, the task is blocked and warned.

#### Scenario: Waiting for a merge (T-TK-02)
- **WHEN** one task depends on another unmixed
- **THEN** remains on hold until the unit is merged

### Requirement: FR-TK-04 Verify en el worktree
The system SHALL run `verify` within the worktree at the end of the agent's turn, with time limit and output saved by reference `log:<id>#verify`. The setup is only repeated if the log fingerprint changed. A failed setup retests the card.

#### Scenario: Avoid repeating setup (WG-07)
- **WHEN** the lockfile did not change since the initial setup
- **THEN** verify does not repeat the setup and the evidence of the setup is kept next to that of the verify

#### Scenario: Verify en paralelo (T-TK-01)
- **WHEN** turns from multiple tasks finish
- **THEN** each check runs on your worktree and the result enters the card

### Requirement: FR-TK-05 card content
The system SHALL include in the card what changed (agent), touched files (`git diff` against base), `verify` result, diff summary, open questions and risk.

#### Scenario: Isolated card (T-TK-01)
- **WHEN** is generated the card of a task
- **THEN** only reflects files and diff of that task

### Requirement: FR-TK-06 Risk calculation
The system SHALL mark high risk if you fail to verify, there are changes outside `scope`, touch sensitive files or diff exceeds 400 lines; mean if it exceeds 120 lines; low in another case.

#### Scenario: Sensitive CI (T-TK-03)
- **WHEN** the task plays `.github/workflows`
- **THEN** the task card marks the risk as high

### Requirement: FR-TK-11 Nunca trabajar en un worktree perdido
The system SHALL check that the worktree of a task remains a valid git worktree before you start the agent, check or resume it to repair; if it is not, SHALL block the task with the motive and do not run anything (BUG-06). If a task is discarded while creating your session, SHALL cancel that session.

#### Scenario: Worktree perdido (WG-03)
- **WHEN** the worktree of a task loses its `.git`
- **THEN** is not verified, nothing is written on the main repo and the task is blocked without resuming the agent

#### Scenario: Discard during startup (WG-04)
- **WHEN** the task is discarded while the hub creates its session
- **THEN** that session is cancelled and the task is dismissed without session

### Requirement: FR-TK-07 Vida del worktree
The system SHALL remove worktree and branch only when merging or deleting, and never as long as the session is still alive.

#### Scenario: Living session (T-TK-05)
- **WHEN** is requested to be discarded with active session
- **THEN** the worktree is not deleted until the session is cancelled

### Requirement: FR-TK-08 Tope de simultaneidad
The system SHALL limit simultaneous tasks with `maxConcurrentTasks` (default 5); the rest wait in order.

#### Scenario: Concurrent verification (T-CC-09)
- **WHEN** there are more tasks than the set-up cap
- **THEN** the surplus stays queued until quota is released

### Requirement: FR-TK-09 Port allocation
The system SHALL assign free ports like `SILKA_PORT_1..n` if the task requests them, without reusing them while the task is alive.

#### Scenario: Ports by task (T-CC-09)
- **WHEN** two tasks request ports concurrently
- **THEN** reciben puertos distintos y libres

### Requirement: FR-TK-10 Changes out of scope
The system SHALL NOT block changes outside `scope` but mark them on the card and raise the risk.

#### Scenario: Out of scope (T-TK-03)
- **WHEN** the diff touches paths outside the declared scope
- **THEN** the card indicates it and increases the risk

### Requirement: NFR-UX-01 Decidir ficha
The system SHALL allow to decide a card in less than 1 minute without opening the transcript.

#### Scenario: Review inbox (T-RV-05)
- **WHEN** the builder opens the inbox
- **THEN** can approve or reject with the summary information on the card

### Requirement: NFR-PORT-01 Plataformas
The system SHALL support Windows, macOS and Linux including space and CRLF paths.

#### Scenario: Verify en Windows (reliability.test.mjs)
- **WHEN** Verify Run Commit Command in Windows
- **THEN** output codes are correctly interpreted

### Requirement: NFR-DISK-01 Uso de disco
The system SHALL warn if the number of live worktrees exceeds `maxConcurrentTasks` plus ready-to-review tasks.

#### Scenario: worktrees Management (T-TK-05)
- **WHEN** sessions are active
- **THEN** no se eliminan worktrees prematuramente

### Requirement: SEC-06 Git commands without hooks
The system SHALL always run git with `-c core.hooksPath=<empty>` so that hooks written by agents do not run in the hub.

#### Scenario: Hook del agente (T-TK-04)
- **WHEN** an agent writes a hook in `.git/hooks`
- **THEN** the hub does not run it when doing git operations

### Requirement: SEC-07 Verification runs only declared commands
The system SHALL run in check only the declared commands in the task by the one who created it, never suggested commands by the agent at its departure.

#### Scenario: Verify declarado (T-TK-01)
- **WHEN** agent suggests another command in text
- **THEN** Silka only runs the command of the `verify` field of the task

### Requirement: SEC-08 High risk and human approval
The system SHALL mark sensitive files as high risk and prevents approval of the non-human manager (see review-inbox).

#### Scenario: Riesgo alto en ficha (T-RV-03)
- **WHEN** file has high risk for sensitive files
- **THEN** the manager receives `E_POLICY` when trying to approve

### Requirement: FR-TK-12 Workspace recipe
The system SHALL leer, si existe, `silka.json` at the root of the repo with `setup`, `run` (named commands),
`archive`, `copy`, `ports`, `runMode` y `shell`, aceptando variantes por sistema (`win` y `posix`). Without the file,
the SHALL behavior be the current (set inferred by lockfile).

#### Scenario: Recipe with a Windows variant (WR-01)
- **WHEN** `silka.json` define `setup` con variantes `win` y `posix`
- **THEN** in Windows is run the `win` variant with the declared shell

### Requirement: FR-TK-13 Unversioned Files
The system SHALL copy the worktree only the files the repo declares in `copy` (`silka.json`) or in
`.worktreeinclude`, and SHALL NOT copy any `.env*` without an explicit input (literal path).
SHALL win over the `.env*` pattern of the secret denial list, except in hard secrets.

#### Scenario: Input explicitly copy the .env.local (WR-02)
- **WHEN** `copy` includes `.env.local` and the file exists without versioning
- **THEN** el worktree recibe `.env.local`

#### Scenario: Without explicit input no .env is copied (WR-02)
- **WHEN** the repo does not declare any `.env*` in `copy` or `.worktreeinclude`
- **THEN** the worktree does not receive any `.env*`

#### Scenario: Secretos duros nunca se copian (WR-02)
- **WHEN** `copy` declara `.env.production`, `.env.eu.production`, `server.pem`, `api.key`, `id_rsa` o `../fuera.txt`
- **THEN** none is copied and each is left in `skipped` with the reason

#### Scenario: Hard secret exclusions always take precedence (WR-02)
- **WHEN** an explicit entry points to `.env.production`, `.env.*.production`, `*.pem`, `*.key`, `id_*`, `~/.ssh` or other pattern of the list other than `.env*`
- **THEN** not copied

#### Scenario: A large coffin does not open secrets (WR-02)
- **WHEN** `copy` includes `.env*` and governs the default denial list
- **THEN** worktree does not receive `.env.local` or `.env.production`

### Requirement: FR-TK-14 Ports and environment per task
The system SHALL reserves for each task a contiguous range of free ports (by default 10) under lock,
checking that they are free, and SHALL expose the `SILKA_PORT` variables to setup, run, verify and to the agent,
`SILKA_WORKSPACE_PATH`, `SILKA_ROOT_PATH`, `SILKA_WORKSPACE_NAME`, `SILKA_TASK_ID` y `SILKA_DEFAULT_BRANCH`.

#### Scenario: Two tasks with no port collision (WR-03)
- **WHEN** two tasks run at once
- **THEN** your port ranges do not overlap and each sees your `SILKA_PORT`

### Requirement: FR-TK-15 Levantar, detener y cerrar
The system SHALL permitir `run <nombre>`, `stop` y `archive` of a task. `archive` MUST stop the tree first
of the task processes, run the command `archive` from the recipe and only after remove the worktree (soltando los
links without following them) and release their ports. With `runMode: exclusive` SHALL have at most a live `run` by
repo.

#### Scenario: Close with a live server on Windows (WR-04)
- **WHEN** is archived a task with its development server running
- **THEN** server stops, worktree is deleted without `EBUSY` and `node_modules` from main repo is intact

#### Scenario: Modo exclusivo (WR-05)
- **WHEN** `runMode` is `exclusive` and there is already a live `run` on the shelf
- **THEN** a second `run` is rejected with the motive

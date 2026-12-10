## ADDED Requirements

### Requirement: FR-TK-12 Workspace recipe
The system SHALL leer, si existe, `silka.json` at the root of the repo with `setup`, `run` (named commands),
`archive`, `copy`, `ports`, `runMode` y `shell`, aceptando variantes por sistema (`win` y `posix`). Without the file,
the SHALL behavior be the current (set inferred by lockfile).

#### Scenario: Recipe with a Windows variant (WR-01)
- **WHEN** `silka.json` define `setup` con variantes `win` y `posix`
- **THEN** in Windows is run the `win` variant with the declared shell

### Requirement: FR-TK-13 Unversioned Files
The system SHALL copy the worktree only the files the repo declares in `copy` (`silka.json`) or in
`.worktreeinclude`. Without an explicit input (literal path, e.g. `.env.local`) SHALL NOT copy any `.env*`
explicit entry SHALL win over the `.env*` pattern of the secret denial list, but MUST NOT win over
`.env.production`, `.env.*.production`, llaves privadas (`*.pem`, `*.key`, `id_*`), `~/.ssh`, otros patrones de la
list or paths outside the repo. A wildcard (e.g. `.env*`) does not count as an explicit input and SHALL pass through the
complete denial list.

#### Scenario: Input explicitly copy the .env.local (WR-02)
- **WHEN** `copy` includes `.env.local` and the file exists without versioning
- **THEN** el worktree recibe `.env.local`

#### Scenario: Without explicit input no .env is copied (WR-02)
- **WHEN** the repo does not declare any `.env*` in `copy` or `.worktreeinclude`
- **THEN** the worktree does not receive any `.env*`

#### Scenario: Secretos duros nunca se copian (WR-02)
- **WHEN** `copy` declara `.env.production`, `.env.eu.production`, `server.pem`, `api.key`, `id_rsa` o `../fuera.txt`
- **THEN** none is copied and each is left in `skipped` with the reason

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

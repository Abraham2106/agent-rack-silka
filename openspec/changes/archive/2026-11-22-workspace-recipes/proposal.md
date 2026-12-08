# Proposal

## Why

A newly created worktree does not always "start": it lacks the `.env*` that git does not versione, does not have ports
to lift a development server without colliding with other tasks, and there is no way to declare how to
prepare, get up and close the project. Driver solves this with recipes for workspace; Silka can
do so in Windows, versioned on the repo.

## What Changes

- Tracked `silka.json` file at the repository root with `setup`, `run` (named commands), `archive`,
  `copy`, `ports`, `runMode` (`concurrent` o `exclusive`) y `shell` (`pwsh`, `cmd` o `bash`), con variantes por
  sistema.
- Copy to worktree files that git does not version according to `copy` y `.worktreeinclude`, respecting the list of
  denial of `agent-containment` secrets. It is an explicit allowlist: a `.env.local` is only copied if the
  repo declares it by name; a `.env*` coffin does not open secrets, and `.env.production`, private keys, `~/.ssh`
  and off-the-shelf routes never copy.
- Tasks (default 10) and standard environment variables `SILKA_PORT`,
  `SILKA_WORKSPACE_PATH`, `SILKA_ROOT_PATH`, `SILKA_WORKSPACE_NAME`, `SILKA_TASK_ID` y `SILKA_DEFAULT_BRANCH`.
- `run`, `stop` and `archive` of a task, with process tree closure in Windows before deleting the worktree.

**Out of reach: ** graphical interface, server preview in the TUI and PR flow.

## Capabilities

### New Capabilities

(ninguna)

### Modified Capabilities

- `isolated-tasks`: worktree is prepared with a versioned recipe (copy, ports, environment) and can be
  levantar, detener y cerrar.

## Impact

- `src/silka/tasks/` (setup, puertos, worktree, cierre), `src/silka/proc.mjs` (process tree), Code Mode
  (`silka.workspace.*`) y la CLI.
- It depends on the `agent-containment` change refusal list to not copy secrets.

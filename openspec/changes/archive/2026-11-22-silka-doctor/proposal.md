# Proposal

## Why

Several today's failures would have been detected in seconds with a diagnosis: the worktrees folder out of
`allowedWorkspaces` (BUG-08), several hubs at a time (BUG-04, a bridge with old code, worktrees orphans or the
We have to check by hand today.

## What Changes

- `silka doctor` command that reviews the environment and says, for each point, if okay, what fails and how to fix it.
- Points: version of Node; agent-rack installed and its config; folder worktrees permitida; un solo hub vivo y
  responding; live brigs and if they run code before the last change; CLIs of the installed agents and with
  session started; worktrees orphans and `node_modules` links; search of repos; size of notes and logs.
- Just read: never fix anything on your own. With `--json` you return the result for the manager to use.

**Out of reach: ** automatic arrangements (`--fix`); user project diagnosis.

## Capabilities

### New Capabilities

- `doctor`: A diagnosis of the Silka environment only with cause and suggested arrangement per point.

### Modified Capabilities

(ninguna)

## Impact

- `src/silka/cli.mjs` (new subcommand) and a `src/silka/doctor/` module.
- Lee `hub.log`, the search of the repos, the runtime of agent-rack and the folder worktrees; no escribe nada.

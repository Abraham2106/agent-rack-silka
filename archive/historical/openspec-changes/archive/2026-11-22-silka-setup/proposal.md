# Proposal

## Why

Putting Silka on a new machine requires several steps by hand: knowing what agents there are, generating the effective config of
agent-rack, record the MCP bridge. `silka doctor` already diagnoses the environment but does not prepare it.
show what would change before you touch anything reduces errors without risking the user's global config.

## What Changes

- `silka setup`: detects installed agents (codex, opencode, cursor) with the same logic as doctor.
- Calculates what would have to be written (effective Silka config and entry of the MCP bridge) and shows a diff.
- By default is `--dry-run` and writes nothing; only `--apply` writes, and only in the Silka config folder.
- Unpowerful: a second execution with `--apply` does not change anything and says so.
- `--json` output for the manager.

**Out of scope: ** install the CLIs agents; edit the global config of agent-rack, Claude or
any agent; create accounts or log in; update versions.

## Dependencias

Reutiliza `silka doctor` (ya archivado). No depende de `model-routing`, `role-skills` ni `review-guardrails`.

## Capabilities

### New Capabilities

- `setup`: preparation of the effective config of Silka and the MCP bridge, with prior view and explicit application.

### Modified Capabilities

(ninguna)

## Impact

- New `src/silka/setup/` module and subcommand in `src/silka/cli.mjs`; extract from `src/silka/doctor/checks.mjs`
  detection of agents to share it.
- Escribe solo bajo `~/.config/silka/`.

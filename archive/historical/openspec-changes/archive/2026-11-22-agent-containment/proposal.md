# Proposal

## Why

A OpenCode agent, who was blocked from `git reset`, used agent-rack on his own to launch an agent from
Codex out of Silka: no task, no card, no verify and no way to know which folder you worked on. Agents can today
create agents, read the state of all tasks and, in principle, write it, although the hub must be the only one
In addition, nothing prevents an agent from reading `.env` or private keys.

## What Changes

- The agents that launch Silka cannot create agent sessions: their environment does not expose the MCP or the CLI of
  agent-rack, and the hub refuses to create requested sessions from a task session above depth
  permitted (default 1: the manager launches, the agent does not).
- Each task sees only its own state: the agent cannot read or write the state of other tasks.
- List of denial of sensitive files (`.env*` salvo `.env.example`, `~/.ssh`, `*.pem`, `*.key`,
  `id_*`): the agent does not receive them in his worktree or in his context, and the high risk mark if a change
  los toca.
- Every blocked attempt is audited and reached the manager as a warning.

**Out of scope: ** a complete operating system sandbox for agents; block the agents network.

## Capabilities

### New Capabilities

- `agent-containment`: limits to what a delegated agent can do outside of his task (create agents, see other
  tasks, reading secrets), with audit.

### Modified Capabilities

(ninguna)

## Impact

- `shims/agent-shim.mjs` and `src/silka/hub.mjs` (agent environment, `harnessFreeEnv`).
- `src/silka/bridge.mjs` (lineage and depth of sessions), `src/silka/tasks/` (state by task, worktree).
- `docs/architecture/security.md`: new threat "agent that launches agents to dodge a block."

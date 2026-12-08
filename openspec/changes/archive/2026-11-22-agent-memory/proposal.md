# Proposal

## Why

Silka forgets between sessions what was decided and what was learned: why an option was ruled out, what failed
before, what the user prefers. Each new agent returns to make the same errors (for example, delete a
worktree without releasing the `node_modules` link. `decisions.jsonl` already exists, but only save decisions and no one
You inject them into the tasks.

## What Changes

- Minimum and own memory about `decisions.jsonl`: inputs with type (`decisión`, `aprendizaje`;
  `preferencia`), short text, labels (files or areas) and source.
- When ordering a task, Silka preplaces the agent's prompt only the inputs relevant to its reach, with
  size cap, and pass them by reference if they don't fit.
- The manager and the human add entries with the API and the CLI; the failed chips can propose a learning
  que el humano confirma.
- Entries won or replaced are marked, not deleted.

**Out of reach: ** semantic search or embeddings; synchronize with Engram (left as optional integration
futura); memoria compartida entre usuarios.

## Capabilities

### New Capabilities

- `memory`: persistent memory of decisions, learning and preferences, injected in a coated way in the
  tasks according to their scope.

### Modified Capabilities

(ninguna)

## Impact

- `src/silka/state.mjs` (decisions), `shims/agent-shim.mjs` or the task order (injection), Code Mode
  (`silka.memory.*`) y la CLI (`silka memory add|ls`).
- It increases the prompt of each task a little; it is linked to the context budget of F5.

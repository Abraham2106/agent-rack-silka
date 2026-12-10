# Proposal

## Why

Today, each task uses the model that is put by the one who orders it or the global `defaultModel` (`src/silka/tasks/manager.mjs`).
Planning and reviewing ask for a strong model; implement no small changes. Without a written rule, the cost and the
quality depends on the manager to remember to choose well, and then no one knows what model each task ran.

## What Changes

- `.silka/routing.json` file that assigns agent and role model (`planificar`, `implementar`),
  `revisar`) and by task size (`chica`, `media` and `grande`.
- When you release the session, Silka resolves agent and model like this: what the task explicitly requests, then the table, then
  the current `defaultModel`. The task cycle does not change.
- Each file keeps the role, agent and model that they ran, and why they were chosen.
- A model not available (according to `models.mjs`) falls to the next of the table and leaves it in the score.

**Out of scope: ** choose model by cost in real time money; retry with a stronger model if
the task fails; change the `models.mjs` model catalogue; routing by prompt content.

## Dependencias

None. It is the optional base of `review-guardrails` (which uses it to choose the reviewer model, but works
sin ella).

## Capabilities

### New Capabilities

- `model-routing`: a versioned table of agent and model by role and size, resolution in order and registration in the
  ficha.

### Modified Capabilities

(ninguna)

## Impact

- `src/silka/tasks/manager.mjs` (resolution when creating the session), `src/silka/tasks/model.mjs`
  the card), a new module `src/silka/routing.mjs`, and the CLI (`silka routing show`).
- No change if `.silka/routing.json` does not exist: current behavior is preserved.

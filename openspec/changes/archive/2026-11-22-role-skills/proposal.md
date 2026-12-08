# Proposal

## Why

The instructions on how to work a role (what to care when implementing, what to look for when reviewing, how to verify) today
they live in the prompt that the manager writes each time. They are repeated, forgotten and not versed. Silka you know
anteponer memoria acotada al encargo (`memoryPrefix`); the same is for role skills.

## What Changes

- Skills as Markdown files in `.silka/skills/<rol>/<nombre>.md` (roles: `implementador`, `revisor`;
  `verificador`), with header that declares role and reach (routes or areas).
- Silka is the only task role skills that match the scope of the task, with a size cap and the
  rest by reference, same as memory.
- `silka skills ls` lists available skills with role, scope and size.
- A poorly formed skull is ignored with warning; it never prevents the task from being launched.

**Out of reach: ** download or install external cataloguing skills; run code from a skill;
skills per user out of the repo; edit skills from the TUI.

## Dependencias

Depends on `agent-memory` (archived): reuses the range selection, the cap and the reference format of
`memoryPrefix` in `src/silka/memory.mjs`. No `model-routing`, `silka-setup` or `review-guardrails` dependent
(The latter can be used for the `revisor` role, but it works without it).

## Capabilities

### New Capabilities

- `role-skills`: skillings for role versioned in the repo and injected in a narrow way in the order.

### Modified Capabilities

(ninguna)

## Impact

- New `src/silka/skills.mjs` module, `src/silka/tasks/manager.mjs` adjustment (pre-set skills next to the
  memoria) y CLI `silka skills ls`.
- The prompt increases something; the cap hinders it.

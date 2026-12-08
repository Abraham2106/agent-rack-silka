# Proposal

## Why

The tab reaches the tray with risk calculated by rules (`src/silka/tasks/risk.mjs`: verify, reach, routes
sensitive, size), but no one reads the diff with reviewer eyes before the human sees it.
independent automatic, cut and without writing permission, filters obvious problems and leaves the human to decide
with more information, without replacing it.

## What Changes

- Optional automatic review step between check and tray: a session of an agent other than the
  implementator reads only the diff and the speed of the task.
- It emits findings with severity (`info`, `media` and `grave`), file and motif, saved in the tab.
- The reviewer cannot write in the worktree: it is released only reading and Silka checks that the worktree did not change.
- A `grave` finding increases the risk of the tab to high (via `risk.mjs`); the decision remains of the human.
- If `model-routing` exists, the reviewer model comes out of the `revisar` role; if not, a defect.

**Out of reach: ** approve or reject only; correct the code; review already mixed commitments; repeat the
loop review; replace the check rates.

## Dependencias

Optional: `model-routing` (role model `revisar`) and `role-skills`, role skills `revisor`; works without
no. Reuse `risk.mjs` and existing review inbox. No circular dependence: the other
changes do not depend on this.

## Capabilities

### New Capabilities

- `review-guardrails`: automatic, curved and read-only review that generates findings with severity and can
  increase the risk of the tab.

### Modified Capabilities

(ninguna)

## Impact

- New `src/silka/review/auto.mjs` module, `src/silka/tasks/risk.mjs` and `src/silka/tasks/card.mjs` settings
  (field of findings and risk) and on the tray (`src/silka/review/inbox.mjs`) to show them.
- An extra session cost per task when activated; it is activated by configuration.

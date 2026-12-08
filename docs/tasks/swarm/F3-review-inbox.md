Task F3: implement the review inbox.

Source of truth: `docs/specs/features/F3-review-inbox.md` (FR-RV-01…08, SEC-08/09, NFR-UX, and acceptance tests) and `docs/architecture/concurrency.md`. Reuse the task manager, store, card, states, and risk logic in `src/silka/tasks/`, and the Code Mode API in `src/silka/codemode/`. At the time of this brief, `silka.review.*` returned `E_NOT_IMPLEMENTED`.

Scope: module `src/silka/review/` (inbox ordenada por riesgo y antigüedad; approve/reject/discard powerful idempowers with version and `E_STALE`; reject the same session with the note; appropriate leave the task ready for the F4 tail without mixing; audit `.silka/reviews.jsonl`approval policy § 3; escape ANSI/OSC of the agent text), connection in the Code Mode API, CLI commands `silka review ls|approve|reject|discard`, y la vista `r` del TUI only if it fits without touching much (if not, leave the logic ready and say so). `test/review.test.mjs` (node:test, sin dependencias nuevas) agregados al script `test` de package.json.

Rules: It works alone in this worktree (`swarm/f3` branch), without commitment or branch change. It runs `npm test` and `node --check` from what was played; if something fails at the terminal, say it. Do not touch the hub of port 8987. It responds in 8 lines or less with the REAL result (npm test numbers) and what was not left.

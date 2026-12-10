Task F3: implement the review inbox.

Source of truth: `docs/specs/features/F3-review-inbox.md` (FR-RV-01…08, SEC-08/09, NFR-UX, and acceptance tests) and `docs/architecture/concurrency.md`. Reuse the task manager, store, card, states, and risk logic in `src/silka/tasks/`, and the Code Mode API in `src/silka/codemode/`. At the time of this brief, `silka.review.*` returned `E_NOT_IMPLEMENTED`.

Scope: module `src/silka/review/` (risk- and age-ordered inbox; approve/reject/discard are idempotent actions with version and `E_STALE`; reject reuses the same session with the note; approve leaves the task ready for F4's queue without merging; audit `.silka/reviews.jsonl` per the approval policy §3; ANSI/OSC escaping of agent text), Code Mode API connection, CLI commands `silka review ls|approve|reject|discard`, and the TUI `r` view only if it fits without touching much (otherwise leave the logic ready and say so). `test/review.test.mjs` (node:test, no new dependencies) added to the `test` script in package.json.

Rules: It works alone in this worktree (`swarm/f3` branch), without committing or changing branches. Run `npm test` and `node --check` in this worktree; if something fails in the terminal, say so. Do not touch the hub of port 8987. It responds in 8 lines or less with the REAL result (npm test numbers) and what is missing.

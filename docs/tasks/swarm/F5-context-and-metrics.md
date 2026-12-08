Task F5: implements context by reference and metrics.

Follow `docs/specs/features/F5-context-and-metrics.md` for requirements, NFR-TOK, and tests. See `docs/specs/silka-v1.md` for reducing context through architecture without discarding evidence. Reuse `src/silka/codemode/token-metrics.mjs` and `output-store.mjs` instead of duplicating them.

Scope: module `src/silka/context/` y `src/silka/metrics/` according to the spec (context shared by reference to hash and size, delivery on demand; metric real measurements - tokens when the agent reports them, estimate marked as such if not - by task and by session; command `silka metrics`; connection to the Code Mode API if the spec requests it). `test/context.test.mjs` y `test/metrics.test.mjs` (node:test, sin dependencias nuevas) agregados al script `test` de package.json.

Rules: It works alone in this worktree (`swarm/f5` branch), without commitment or branch change. It runs `npm test` and `node --check` from what was played; if something fails at the terminal, say it. Do not touch the hub of port 8987. It responds in 8 lines or less with the REAL result (npm test numbers) and what was not left.

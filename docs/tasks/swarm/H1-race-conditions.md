Task H1: fixes the existing race conditions in the state of Silka.

Real source: read `docs/architecture/concurrency.md` (§ 2 Table C-01... C-07, § 4 invariants, § 5 tests) and `docs/adr/0007-file-backed-state.md`. Implement exactly what they say.

Scope (only these files and their tests):
- `src/silka/lock.mjs`:
  - C-01: to break a rancid lock in an atomic way (rename me to a unique name and verify the owner seen).
  - C-02: atomic replacement without deleting the destination before (in Windows `rename` replace if the destination is not open; retry, and as the last `copyFile` resource).
  - C-03: the lock owner keeps PID **y** process start time; a live PID with another start hour counts as dead.
- `src/silka/models.mjs` (C-04): read-modidy-write cache, not available and recent under `withFileLock`.
- `src/silka/interrupt.mjs` and the shim interruption monitoring part (C-05, C-06):
  - the orders are indexed by turn id (`task.id` of `.silka/tasks.json`), not by PID; the shim only accepts orders with its id;
  - records an explicit link session ↔ turn instead of the heuristic `shimPidForSession`;
  - maintain compatibility with the caller today: `commands.mjs`, `bridge.mjs` and `ui.mjs`.
- `src/silka/connect.mjs` (C-07): atomic writing of external configs.
- Add T-CC-01…T-CC-06 from concurrency.md §5 in `test/concurrency.test.mjs` using `node:test` and real child processes. Use no new dependencies. Include the file in the package.json `test` script.

Reglas:
- It works alone in this directory (it is a git worktree in the `swarm/h1` branch). Do not commit, do not change branch, do not touch `src/silka/bridge.mjs` except for the minimum for the log link ↔ turn, or `src/silka/ui/`.
- Do not turn off or reboot the hub of port 8987, or kill processes not that you have not launched.
- `npm test` must pass complete and `node --check` in all the touched.

When finished it responds in 8 lines or less: what correction did you do for each C-0x, files and `npm test` result.

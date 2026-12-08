Task F2: implements isolated tasks, Silka verification and review cards.

Implement the task model, state machine, FR-TK-01…10, SEC-06…08, and T-TK-01…05 from `docs/specs/features/F2-isolated-tasks.md`. See `docs/adr/0005-worktree-per-task.md` and decisions D-06 through D-08 in `docs/architecture/concurrency.md`.

Scope:
- New module `src/silka/tasks/`:
  - task model and validation (FR-TK-02);
  - state machine manager, where **The hub is the only writer** and each transition is recorded;
  - `git worktree` and `silka/<id>` branch from the base commit (FR-TK-01);
  - dependencias (FR-TK-03), tope de simultaneidad (FR-TK-08), puertos bajo lock (FR-TK-09);
  - execution of `verify` in the worktree with time limit and log per reference (FR-TK-04);
  - file file and diff calculated with git, not as the agent says (FR-TK-05);
  - riesgo (FR-TK-06, FR-TK-10);
  - vida del worktree (FR-TK-07).
- **Always** run Git with `-c core.hooksPath=<empty-directory>` (SEC-06), via one shared Git helper.
- Status of tasks in `<repo>/.silka/tasks-v1/` using `withFileLock` and `writeAtomic` `src/silka/lock.mjs`, already corrected in H1.
- Connect the Code Mode API, which today responds `E_NOT_IMPLEMENTED`: `silka.plan.fromFile` / `fromList`, `silka.launch(plan)` with worktree insulation, and `silka.card(id)`. See `src/silka/codemode/`
- CLI: `silka task run <plan-file>` and `silka task ls`.
- `test/tasks.test.mjs` tests (`node:test`, without new dependencies, with a temporary repo git and a false agent writing files): T-TK-01... 05, invalid transitions rejected and risk by sensitive files. Add it to `test` script.

Reglas:
- It works alone in this directory (git worktree of the `swarm/f2` branch). Do not commit or change branches.
- **Run the ** tests: `npm test` must pass complete and `node --check` in everything you touch. If the terminal fails, say it explicitly in your response.
- Do not turn off or reboot the hub of port 8987. If you need a hub, use a temporary config with another port and turn it off at the end.
- No dejes procesos vivos tuyos al terminar.

When finished it responds in 10 lines or less: files, `npm test` REAL result (numbers), which test covers each SEC and what was not left.

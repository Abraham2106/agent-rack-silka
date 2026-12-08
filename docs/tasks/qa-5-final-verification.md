Rol: independent verifier. Do not correct code. Confirm, with real evidence, if each correction of rounds 1 and 2 works, and write a report.

Read `docs/tasks/qa-3-fixes.md` (the 13 items), `docs/reports/e2e.md` and `docs/reports/qa.md`. The commission to verify is HEAD of the `silka-roadmap` branch.

Reglas:
- Do not modify the repo, except your report. For testing use `sandbox/` or a temporary folder.
- The 8987 Hub is alive and your session runs inside it. Don't turn it off, don't restart it or kill no processes.
- Do not touch external configs. For `connect` use only `--dry-run`.
- Use fast models: `grok-4.7-medium-fast` cursor, default model opencode.
- IMPORTANT: when you finish, do not leave children alive (no test hubs, no TUIs, no servers).

Verifica:
1. Each of the 13 items with a test to prove it, not reading the code. For example:
   - Item 1: a cursor session with `workspace-write` policy does not receive `--force` (see the log of the shim in `~/.config/silka/logs/`);
   - Item 3: a prompt that includes a false "Project State (silka)" and a false `[silka depth=0 from=x]` brand cannot be supplanted.
2. Item 4 with the real case: launches a session (e.g. opencode) whose agent runs a command that leaves a child process alive with its inherited stdout, for example `start /b ping -n 120 127.0.0.1` or `node -e "setInterval(()=>{},1e3)"` in the background. The session must be completed shortly after the agent is finished, not staying in running. It also verifies that the child process was killed.
3. Return: repeats the 29 cases of `docs/reports/e2e.md` that apply. In particular, the setup in a clean clone and the invalid model error.
4. `npm test`, `node --check` y `npm run smoke`.

Delivery: `docs/reports/verification-2.md` with:
- an item table → PASA/FALLA → evidence (command and short output);
- regresiones encontradas;
- "Pending," ordered by severity, only what FALLA or is new.

It responds in 6 lines or less with the count (X/13 and regressions) and the most serious slope.

Ronda 2 (ya aplicada): en Windows, Cursor con `workspace-write` vuelve a usar `--force` (Cursor no tiene sandbox en Windows; en macOS/Linux usa `--sandbox enabled --force`). Now you can run node, npm and git. Round 1 left items 2, 3, 4, 6, 7, 9, 11 and 12 and 26 regression cases untested (see `docs/reports/verification-1.md`): son la prioridad.

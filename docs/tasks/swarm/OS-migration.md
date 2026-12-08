Task OS: migrate Silka v1 specs to OpenSpec format (only documentation, no code).

OpenSpec is already installed (`npx openspec`, v2.1.1) y configurado en `openspec/config.yaml`: lee su `context` y sus `rules` before you start. For the exact format look `npx openspec --help`, `npx openspec show --help` and the skills in `.claude/skills/openspec-*/SKILL.md`.

Sources to be migrated (complete):
- `docs/specs/features/F1-code-mode.md` … `F5-context-and-metrics.md`
- What was implemented after and without own spec, from the commitments `feat(A)`, `feat(I)`, `fix(B7)`, the reconnection with the hub and `perf(ui)` (usa `git log` y `git show --stat`) and the Briefs `docs/tasks/swarm/A-reliability.md`, `I-integration.md`, `B7-wait-for-message.md`.

Destination: a speed per capacity in `openspec/specs/<capacidad>/spec.md`: `code-mode`, `isolated-tasks`, `review-inbox`, `merge-queue`, `context-metrics`, `reliability`, `integration-waves`, `hub-connection`, `tui`. Each with Purpose and Requirements; each with its original ID at the beginning of the title (FR- *, NFR- * and SEC- *) and at least one Scenario WHEN/THEN that name the test that covers it (T- *, HL- *, TP- *, RR - *, I-WV- *...). For what does not have ID (wave A, integration, reconnection, TUI), crea IDs nuevos con prefijo FR-RL-, FR-IW-, FR-HC-, FR-UI- and say it in your answer. FR-RV-07 vista TUI, FR-MQ-02 manual reorder) is marked in the text of the requirement as slope, not omitted.

Luego:
1. Replace the content of each `docs/specs/features/F*.md` with a line that points to your spec in `openspec/specs/` (do not delete the files).
2. In `docs/architecture/traceability.md`, change the spic column of each row to point to `openspec/specs/<capacidad>/spec.md` without touching the rest.
3. `npx openspec validate --specs --strict` must pass without errors.

Reglas: trabaja SOLO en este worktree (rama `swarm/os`), without commitment or branch change. Do not touch `src/`, `test/` ni `docs/adr/`. Finish with a message of 8 lines or less: created capacities, number of requirements per capacity, IDs nuevos inventados, resultado REAL de `openspec validate`.

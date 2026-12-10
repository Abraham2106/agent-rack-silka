Task OS: migrate Silka v1 specs to OpenSpec format (only documentation, no code).

OpenSpec is already installed (`npx openspec`, v2.1.1) and configured in `openspec/config.yaml`: read its `context` and `rules` before you start. For the exact format, check `npx openspec --help`, `npx openspec show --help` and the skills in `.claude/skills/openspec-*/SKILL.md`.

Sources to be migrated (complete):
- `docs/specs/features/F1-code-mode.md` … `F5-context-and-metrics.md`
- What was implemented after and without own spec, from the commits `feat(A)`, `feat(I)`, `fix(B7)`, the hub reconnection and `perf(ui)` (using `git log` and `git show --stat`) and the briefs `docs/tasks/swarm/A-reliability.md`, `I-integration.md`, `B7-wait-for-message.md`.

Destination: one spec per capability in `openspec/specs/<capability>/spec.md`: `code-mode`, `isolated-tasks`, `review-inbox`, `merge-queue`, `context-metrics`, `reliability`, `integration-waves`, `hub-connection`, `tui`. Each with Purpose and Requirements; each with its original ID at the beginning of the title (FR- *, NFR- * and SEC- *) and at least one Scenario WHEN/THEN that name the test that covers it (T- *, HL- *, TP- *, RR - *, I-WV- *...). For capabilities without IDs (wave A, integration, reconnection, TUI), create new IDs with FR-RL-, FR-IW-, FR-HC- and FR-UI- prefixes and say so in your reply. FR-RV-07 TUI view, FR-MQ-02 manual reorder) is marked in the requirement text as pending, not omitted.

Then:
1. Replace the content of each `docs/specs/features/F*.md` with a line pointing to its spec in `openspec/specs/` (do not delete the files).
2. In `docs/architecture/traceability.md`, change the spec column of each row to point to `openspec/specs/<capability>/spec.md` without touching the rest.
3. `npx openspec validate --specs --strict` must pass without errors.

Rules: work ONLY in this worktree (`swarm/os` branch), without committing or changing branches. Do not touch `src/`, `test/` or `docs/adr/`. Finish with a message of 8 lines or less: capacities created, number of requirements per capacity, invented new IDs, REAL `openspec validate` result.

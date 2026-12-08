Rol: QA and Silka reviewer (code, UX of TUI and product). Do not correct code. You review and write a priority report.

Read the README and `docs/project-proposal.md` for Silka's goals: low-token delegation to Codex, Cursor, and OpenCode; a TUI for viewing and guiding sessions; a bridge between agents; and verifiable shared state. Review `src/silka/`, `shims/agent-shim.mjs`, and `scripts/`.

Reglas:
- You just read and run commands that don't change anything.
- The hub of port 8987 is alive and a session of another agent runs inside it. Do not turn it off, do not restart it, or kill no processes. You can open the TUI (`node src/silka/cli.mjs ui`) to look at it.

What to review:
1. Correction: race conditions (e.g. several processes writing `~/.config/silka/*.json` or `.silka/*`), errors that are swallowed in silence, orphan processes, timeouts, Windows signals, space routes.
2. Safety: the hub's token, what the bridge, `--force` cursor, permitted workspaces, injection via the `[silka ...]` brand in prompts, and secrets in logs (`shims/logs/`).
3. Tokens economy, which is the main objective: how long are the summaries and the state block? Anything that gets to the manager is enough?
4. TUI UX: clarity, consistency, shortcuts, empty states, error messages, 100 columns and a narrow terminal, colors. Put 5 concrete improvements with greater impact.
5. Mantenability: duplication, too large files (e.g. `ui.mjs`), internal agent-rack (`agent-rack/dist/...`, which can be broken when updating, absence of automatic tests (propon to cover with `node:test`.)
6. Product: What is left for someone to use without help? Docs, setup, defaults, uninstallation and data cleaning (growth of `sessions.json`, `notes.jsonl` and `.silka/`).

Delivery: writes `docs/reports/qa.md` with:
- General verdict in 3 lines.
- Numerable findings, each with severity (alta/media/baja), file: line, problem and suggested arrangement (concrete).
- In the end, "Top 8 to correct now," in order.

It responds in 6 lines or less with the verdict and the 3 most serious findings.

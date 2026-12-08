Rol: Silka E2E tester. Do not correct code. Try everything from point to point and write a report.

Contexto: Silka es este repo. Tiene `src/silka/` (hub, TUI, steer, notas, bridge, connect, estado compartido, graph), `shims/agent-shim.mjs`, `scripts/setup.mjs`, `scripts/smoke.mjs` y `scripts/delegate.mjs`. The README describes how it is used. installed agents: codex, opencode (model opencode/hy4-flash-free) y cursor.

Reglas:
- Do not modify repo files except your report. For tests use `sandbox/` or a temporary folder.
- The hub of port 8987 is alive and your session runs inside it. Do not turn it off, do not restart it or kill processes. Cancel only the sessions you believe.
- Do not touch the configs of `~/.codex`, `~/.cursor`, `~/.config/opencode` or Claude Code. Use `connect` only with `--dry-run`.
- To save, use quick models in your tests: `grok-4.7-medium-fast` cursor and opencode the default model.

What to test (each case: command, expected result, real result, PASA/FALLA):
1. Installation from scratch: `git clone` of this repo to a temporary folder, `npm run setup -- --no-register --no-skill --workspace <tmp>` and `npm run silka -- --help`.
2. CLI: `ls`, `run` (los tres agentes), `send` (en cola y directo), `steer`, `note`, and errors: without hub, non-existing agent, id non-existing, invalid model and unallowed workspace.
3. Bridge con un cliente MCP (`@modelcontextprotocol/sdk`) contra `node src/silka/cli.mjs bridge`: listTools, `opencode_run`, `silka_notes`, `silka_state`, `silka_decide`, `silka_changes`, and keep it deep (`SILKA_DEPTH=2`).
4. State shared in `sandbox/`: two consecutive sessions (the second should receive the change of the first) and two on the same file (conflict and note).
5. Graph: `silka graph status` y `silka graph build sandbox`.
6. Codex delegating to opencode for the bridge: parentSessionId, depth 1 and short summary.
7. TUI: give it to a terminal and test what you can: list, live panel, `?`, `e`, `n`, `i`, `m`, `c` with confirmation and `q`Write down what you couldn't prove.
8. `npm run smoke`.

Delivery: writes `docs/reports/e2e.md` with:
- Resumen: X/Y pasan.
- Tabla de casos.
- List of failures, each with severity (alta/media/baja), how to reproduce it and the suspicious file or function.

It responds in 6 lines or less with the count and the 3 most serious faults.

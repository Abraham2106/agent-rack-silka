# Proposal

## Why

MCP bridge from Silka today exposes 22 tools to the manager (agent-rack and Silka's own).
Mode exists just to not load all of them: with `silka_search` and `silka_execute` the manager discovers the API
by parts and makes in a call what were before many. Expose the 22 cancels that savings in each session and,
In addition, it leaves hand-held tools that an agent can use to get out of his or her task (for example, create sessions of
agente).

## What Changes

- **BREAKING:** por defecto el bridge expone solo `silka_search` y `silka_execute`. Everything else (create and list
  sessions, send, notes, status, review, merge) is accessed through the Code Mode API (`silka.*`).
- Express compatibility mode (`SILKA_BRIDGE_TOOLS=all` or bridge option) for customers still
  need the classic tools; it is documented as transitory.
- The Code Mode API covers everything the classic tools do today, so that the minimum mode does not lose
  funciones.
- The effect is measured with `/context` and `claude plugin details` before and after.

**Out of scope: ** change the tools of agent-rack itself; the delegated agents (their access limits it to the
change `agent-containment`).

## Capabilities

### New Capabilities

(ninguna)

### Modified Capabilities

- `code-mode`: the bridge exposes only Code Mode by default, with an explicit compatibility mode, and the API
  covers all operations of the classic tools.

## Impact

- `src/silka/bridge.mjs` (toollist), `src/silka/codemode/` and `silka.d.ts`
  `silka connect` (register in the harnesses).
- `delegar`, which today mentions classic tools (`codex_run` and `cursor_run`).
- Customers who call classic tools by name must activate the compatibility mode or migrate.

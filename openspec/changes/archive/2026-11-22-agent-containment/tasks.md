# Tasks

## 1. Agentes que no crean agentes

- [x] 1.1 Remove from the agent environment (shim and hub) access to MCP and agent-rack CLI and verify with a test that the agent environment does not expose them
  - Codex: the shim throws it with `-c mcp_servers.agent-rack.enabled=false` al llegar al tope (`codex mcp list --json`). OpenCode 2.x: sus MCP It launches a service that does not inherit the environment, so the shim uses `--standalone` y el bridge hereda `SILKA_DEPTH` and hides the tools that create agents (tested with OpenCode real: depth 0 expone `agent_*`, depth 1 solo `silka_state/changes/decisions`). Cursor: in headless mode does not load the MCP de agent-rack nor to depth 0 on this machine, so there is nothing to remove or the positive branch could be tested; if it is loaded, the same bridge filter applies. `agent-rack` by shell it is not blocked (it is out of this task).
- [x] 1.2 Apply in the hub the depth limit on the already recorded session lineage and verify with depth tests 1 and 2 (AC-01, AC-02)
  - El hub es agent-rack and does not see who calls: the agents speak to him on the bridge of Silka, so the lowest point that Silka control is the bridge, which uses the registered lineage (`origins`, `resolveLineage`) when the environment does not bring `SILKA_DEPTH`. Default 1 (before 2); `SILKA_MAX_DEPTH=2` allows for one more level.
- [x] 1.3 Test with a real agent who tries to launch another and verify that it is rejected (run `npm run e2e:worktree` and the new test)
  - `npm run e2e:contencion` (real bridge + OpenCode real to depth 1: does not have the tool, `E_POLICY`, auditioned attempt) and `npm run e2e:worktree`.

## 2. State by task

- [x] 2.1 Limit the state readings and scriptures of an agent to his own task and verify with one test that read another given `E_POLICY` (AC-03)

## 3. Secretos

- [x] 3.1 Configurable denial list with default values and verify that worktree does not receive `.env` (AC-04)
- [x] 3.2 High risk on the tab if the diff touches the list and checks with a test (AC-05)

## 4. Audit and documentation

- [x] 4.1 Audit and inform the manager of each blocked attempt and verify with a test (AC-06)
- [x] 4.2 Add the threat "agent that launches agents to avoid a lock" to `docs/architecture/security.md` and verify that it links to SEC-15.. 17

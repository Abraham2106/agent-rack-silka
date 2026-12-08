# Changes

Format: the most recent first. The why of each decision is in `docs/adr/` and requirements in
`openspec/specs/`.

## Delivery version (2026-11-22)

Stabilisation of the platform and closure of gaps against similar tools (gentile- ai, Driver).

### Diagnosis and environment
- `silka doctor`: diagnosis of only reading the environment (hubs, brides with old code, CLIs, worktrees
  orphaned worktrees and allowed worktrees). Use `--json` for the manager.
- `silka setup`: detects the installed agents and prepares the effective config of Silka.
  `--apply` writes only in the Silka folder and never in the user's global config.

### Context of agents
- Decision memory, learning and preferences, injected by range with a maximum of 2 KB.
- The role skills (implementator, reviewer, verifier) in `.silka/skills/`, injected with a size cap.
- Notes per session, paid and volatile; conflicts become a state of work and not repeated notes.

### Models and revision
- Rating of models by role and task size (`.silka/routing.json`, `silka routing show`) with registration of
  model that ran each task. Without the file the cycle does not change.
- Self-checked (default deactivated): independent reviewer, reading only; a serious finding
  increases the risk of the tab to high and approval awaits review.

### Seguridad
- The agents launched by Silka do not create other agents (depth limit on the bridge), do not see other tasks
  and do not receive `.env`, keys or `~/.ssh`. Each blocked attempt was repeated and told the manager.
- `.env` is only copied to worktree if the repo explicitly declares it; `.env.production` and keys
  nunca se copian.

### Workspace
- Receta `silka.json` versionada: `setup`, `run`, `archive`, `copy`, `ports`, `runMode`, `shell`. Rango de puertos
  by task and variables `SILKA_*`. `silka workspace run|stop|ls|archive` closes the process tree in Windows
  before deleting the worktree.

### Quality and measurement
- `evals/`: quality suite with precision floor that blocks the merge, graders per code and per section, and shipping
  by Batch API (`docs/evals.md`). Run without a network with a false model.
- Benchmark tokens of the manager with real use of the supplier (`docs/benchmarks/`). The first measurement with a
  free model does not meet the 70% target and its quality is not valid; the runner was corrected, but the repetition
  It's not over.
- Now-determinist load-sensitive tests (ephemeral ports, simulated watches, wait with a height).

### Pendiente conocido
- Repeat the mark with the corrected runner and file the `token-benchmark` change.
- The `bridge-code-mode-only` change remains unimplemented (0 of 7 tasks).
- The only reading mode of the reviewer is passed to the hub, but it is not verified that each agent applies it; the
  security right is the check that the worktree was the same.
- Evals with real model: OpenCode adapter already runs in Windows (shell, stdin prompt, tree closure
  The exact smoke suite with `opencode/hy4-flash-free` gave 6/6 with real use of the supplier
  (376733 entry tokens, 3520 exit, 0 USD). The rubric suite is still not executed with the royal judge and does not
  He measured his accuracy against good and bad answers.
- Cursor cannot be checked from Silka (do not load the MCP in headless mode in the development machine).
- An agent with shell could still invoke the CLI `agent-rack` directly.

<p align="center">
  <a href="https://github.com/Abraham2106/agent-rack-silka">
    <img src="docs/assets/logo-silka.png" alt="Silka" width="100%" />
  </a>
</p>

<h1 align="center">Silka</h1>

<p align="center">English · <a href="README.es.md">Español</a></p>

<p align="center"><strong>Leave a team of coding agents working on your computer until its goal passes your tests.</strong></p>

<p align="center">
  A local coordinator for Claude Code, Codex, OpenCode and Cursor, built on <a href="https://github.com/lakpriya1s/agent-rack">agent-rack</a>.<br/>
  Runs on Windows, macOS and Linux.
</p>

<p align="center">
  <a href="#installation">Install</a> ·
  <a href="#delegate-a-task">Delegate a task</a> ·
  <a href="#ensembles">Ensembles</a> ·
  <a href="docs/reference.md">Reference</a>
</p>

## What it does

- **Delegate.** Claude Code, or any client that speaks MCP, gives a task to another agent and goes on with its own work.
- **Isolate.** Each project task gets its own Git branch and worktree. Your checkout stays as it was.
- **Share.** Several clients on the same computer open the same project, see its tasks and continue them.
- **Work alone.** An ensemble is a coordinator with its workers. It divides a request, reads what they deliver and asks for corrections until a commit passes the tests that you chose.
- **Watch.** A terminal UI and a local web page show who is working, on what, and what has passed.

Silka runs the agent CLIs that you already have, with your own accounts. It does not push, open pull requests or publish the hub.

## Status

Silka is in beta and has no stable release yet.

| Part | Status |
|---|---|
| Delegation, worktrees, shared projects, review and merge queue | Works. This is what the beta promises. |
| Ensembles | Experimental and opt-in. They live in the branch [`docs/silka-ensembles-direction`](https://github.com/Abraham2106/agent-rack-silka/tree/docs/silka-ensembles-direction) until they are merged. |
| Run memory, variants, budgets, sync between machines and the other `SILKA_RUN_*` flags | Experimental, off by default. Their value has not been measured. |

What we know about ensembles so far:

- **With simulated agents:** 20 ensembles of 15 agents ran in one hub. Work survived when the hub was killed halfway, and nothing was launched twice.
- **With real agents:** on three small tasks, one agent alone passed every hidden test in about three minutes, and the ensemble took three to five times longer. Use one agent for small work.
- **Not shown yet:** that a team beats one agent on large work that can be divided. That comparison is still running.

## Installation

You need **Node.js** 20 or newer (22 recommended), Git and at least one of these CLIs:

| Agent | Install | Sign in |
|---|---|---|
| Codex | `npm i -g @openai/codex` | `codex login` |
| OpenCode | `npm i -g @opencode/cli` (on Windows, version 1 first needs `npm rm -g opencode-ai`) | `opencode auth login` |
| Cursor | [cursor.com/cli](https://cursor.com/cli) | `cursor-agent login` |

```bash
git clone https://github.com/Abraham2106/agent-rack-silka.git
cd agent-rack-silka
npm run setup
```

Setup installs the dependencies, finds your CLIs, writes the local configuration and registers Silka in Claude Code. Restart Claude Code afterwards. Then check the result:

```bash
npm run -s silka -- doctor
```

On Linux, install Python 3, Make and a C/C++ toolchain first (`python3` and `build-essential` on Debian and Ubuntu). See the [setup options](docs/reference.md#setup-options) to choose folders, models and permissions.

## Delegate a task

Ask Claude Code in your own words:

> Delegate pagination for `/users` to Codex. Keep the API contract unchanged, run the integration tests, and tell me which files you changed.

A good task says four things: what to do, what not to touch, what to deliver and how to check it.

To use the same hub from the other clients:

```bash
npm run silka -- connect all
```

An agent started by Silka cannot start another one unless you raise `SILKA_MAX_DEPTH`.

To let several clients share a project, or to give one a restricted connection, see [delegating by alias and role](docs/reference.md#delegate-by-project-alias-and-role).

## Ensembles

```mermaid
flowchart LR
    U["Your request and your tests"] --> C["Coordinator"]
    C -->|asks for work| H["Hub"]
    H -->|starts, within the grant| W["Workers, one worktree each"]
    W -->|commit| T["Hub runs your tests"]
    T -->|verdict| C
    C -->|all tests pass| G["Goal reached"]
```

Silka decides who may act, what they may touch, how much they may spend and what counts as proven. How to do the work is left to the agents.

- **Only a test that ran counts.** An agent that says it finished proves nothing. The hub runs your tests on a clean copy of the exact commit.
- **It survives interruptions.** Every step is in a journal. After a crash or a wait for quota the hub continues where it was.
- **It has limits.** You give each ensemble a number of turns, an expiry date and the agents it may use.
- **It can grow.** An ensemble can ask for others, with turns and agents taken out of its own. Stopping the parent stops them all.

You allow an ensemble in a policy file that only you control:

```json
{
  "grants": [{
    "id": "<ensemble id>",
    "project": "<project session id>",
    "agent": "codex",
    "mode": "workspace-write",
    "allowCodexCommits": true,
    "maxTurns": 60,
    "expiresAt": "2027-01-31T00:00:00Z",
    "coordinator": {
      "persist": true,
      "workers": { "maxActive": 4, "check": { "tests": ["test/all.test.mjs"], "protect": ["test"] } }
    }
  }]
}
```

1. Open the ensemble with your request: [ADR-0032](https://github.com/Abraham2106/agent-rack-silka/blob/docs/silka-ensembles-direction/docs/adr/0032-named-ensembles.md).
2. Start a hub of its own with that policy: [ADR-0033](https://github.com/Abraham2106/agent-rack-silka/blob/docs/silka-ensembles-direction/docs/adr/0033-hub-authority.md).
3. Follow it:

```bash
npm run silka -- ensembles serve               # live page on 127.0.0.1
npm run silka -- ensembles stats               # failed checks, turns per accepted commit
npm run silka -- stop --all --config <profile> # pause it and cancel what is running
npm run silka -- resume --config <profile>
```

The checks run the delivered code with your permissions and outside the agent's sandbox. Use them where you would run that code without reading it first. The coordinator and its workers are described in [ADR-0035](https://github.com/Abraham2106/agent-rack-silka/blob/docs/silka-ensembles-direction/docs/adr/0035-coordinator-workers.md).

## Terminal UI

```bash
npm run silka -- ui
```

It lists the sessions, their status and who started them. Press `n` for a new session, Enter to write to the selected one, Ctrl+E for the ensembles and `?` for the other keys. The [reference](docs/reference.md#terminal-ui) has every command.

## Configuration

| File | What it holds |
|---|---|
| `silka.json` | How a worktree of this repository is prepared, run and archived ([recipe](docs/reference.md#workspace-recipe-silkajson)). |
| `.silka/routing.json` | Which model each role and task size uses. |
| `.silka/skills/<role>/` | Short guidance for each role. |
| `agent-rack.config.json` | Agents, allowed folders and permissions of this computer. Setup writes it and Git ignores it. |

## Security

- Agents work only inside `allowedWorkspaces`, with the policy `workspace-write` by default.
- **A worktree is not a sandbox.** Codex has one of its own. Cursor on Windows has none, and OpenCode depends on its permissions ([details](docs/reference.md#cursor-policies)).
- Agents do not receive `.env` files, keys or `~/.ssh`, and variables that look like secrets are removed.
- The hub listens only on this computer and asks for a token.

## Tests

```bash
npm test                        # the whole suite, without a model
npm run typecheck
node scripts/e2e-delegation.mjs # real hub, simulated agent
npm run e2e:worktree            # real agent: uses your quota
```

## Troubleshooting

| Symptom | Fix |
|---|---|
| Something does not start | `npm run -s silka -- doctor` says what is wrong and how to fix it. |
| `The 'X' model is not supported when using Codex with a ChatGPT account` | `npm run setup -- --codex-model <supported model>` |
| OpenCode: `API key has expired` or `requires more credits` | `opencode auth login`, or another model with `--opencode-model`. |
| OpenCode: `OpenCode X or newer is required to use the free tier` | `npm i -g @opencode/cli@latest` |
| OpenCode 2 writes outside the worktree | Put `"*": "ask"` first in `permission.external_directory` of your `opencode.json`. |
| Cursor: `Authentication required` | `cursor-agent login` |
| `workspace ... not allowed` | `npm run setup -- --workspace <dir>` |

## More

[Reference](docs/reference.md) · [Architecture and decisions](ARCHITECTURE.md) · [Requirements](openspec/specs/) · [Changes](CHANGELOG.md) · [What comes later](FUTURE.md) · [Evals](evals/README.md)

MIT license. [agent-rack](https://github.com/lakpriya1s/agent-rack) is MIT too.

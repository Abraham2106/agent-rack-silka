<p align="center">
  <a href="https://github.com/Abraham2106/agent-rack-silka">
    <img src="docs/assets/logo-silka.png" alt="Silka: One project session across tools, one Git worktree per task" width="100%" />
  </a>
</p>

<h1 align="center">Silka</h1>

<p align="center">English · <a href="README.es.md">Español</a></p>

<p align="center"><strong>Share a project session across coding tools while keeping each task in its own Git worktree.</strong></p>

<p align="center">
  A local coordinator for coding agents, built on <a href="https://github.com/lakpriya1s/agent-rack">agent-rack</a>.
</p>

<p align="center">Runs on Windows, macOS, and <a href="#installation">Linux</a>.</p>

<p align="center">
  <a href="#installation">Get started</a> ·
  <a href="#share-a-project-session-across-clients">Share a project</a> ·
  <a href="#terminal-ui">Open the terminal UI</a> ·
  <a href="#tests">Run the tests</a>
</p>

## One project, multiple sessions

Open a project from Claude Code. Another authorized client on the same computer can find it in Silka and delegate two tasks, one for the API and one for the web. Both tasks start from the same commit, each gets its own branch and worktree, and your original checkout stays untouched.

```mermaid
flowchart LR
    A["Claude Code opens the project"] --> B["Silka pins the base commit"]
    C["Another client finds the session"] --> B
    B --> D["API task in its own worktree"]
    B --> E["Web task in its own worktree"]
    D --> F["Status, changed files, and reported tests"]
    E --> F
```

| If you want to… | Use… |
|---|---|
| Hand off a task and keep working | The [agent bridge](#agent-to-agent-bridge) for Claude Code, Codex, OpenCode, or Cursor. |
| Pick up a project another client opened | The [local project connector](#share-a-project-session-across-clients). Resending the same task with the same key does not create another session. |
| See who's working, what's queued, and where each conversation left off | Silka's [terminal UI](#terminal-ui). |
| Set up, run, or configure isolated worktrees | The [workspace recipe](#workspace-recipe-silkajson). |

## Beta scope

What the beta promises is what has tests **and** a measured or demonstrated result (`docs/reports/triage-branch-a.md`, `test/contract/`):

- **Promised:** delegating to Codex/OpenCode/Cursor in isolated worktrees, waiting for and following up on a session, shared project sessions, review/merge queue, and persistent runs with launch receipts. A receipt records the Silka version and git revision that minted it. A mission supervisor, one-time decision gate, send-turn reservation and event-driven wake run by default.
- **Shipped, not yet measured** (on by default or CLI-only, tested, value unproven): telemetry and the static trace viewer, the rack CLI/dashboard, presence/roles/takeover on one host, connectors and safety approvals, local template registry.
- **Experimental, off by default** (set the flag to `1` to opt in; no measured value yet): `SILKA_RUN_MEMORY` (run memory), `SILKA_RUN_VARIANTS` (best-of-N variants), `SILKA_RUN_BUDGETS` (budgets and exact-match cache), `SILKA_RUN_A2A` (agent-to-agent messages), `SILKA_RUN_SELFEDIT` (self-edit proposals; applying one cannot complete through the MCP tools today because the evaluation step is not exposed), `SILKA_RUN_SNAPSHOTS`, `SILKA_RUN_SCHEDULER`, `SILKA_RUN_SYNC` / `SILKA_RUN_AUTOSYNC`. Evidence per feature: `docs/reports/beta-p2-verdicts.md`.
- **Postponed:** see [FUTURE.md](FUTURE.md) (CRDT/multi-writer, automatic placement, live trace viewer, webhook listener, email/calendar, real chat/voice clients, hosted registry, microVM sandbox, exercised real LLM judge).

**Two bridges, two scopes.** The general bridge connects several CLIs. In shared project sessions, a client such as Claude Code opens and coordinates the project, and sandboxed Codex workers make the edits. A client such as Dot needs access to that computer and its own configured connector. Silka does not expose the hub publicly or set up a cloud connection for you.

## Installation

You need **Node.js** (22 recommended) and at least one CLI from the table. To use Claude as the coordinator, install [Claude Code](https://claude.com/claude-code) too.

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

On Linux, install Python 3, Make, and a C/C++ toolchain first (on Debian/Ubuntu: `python3` and `build-essential`). Setup builds `node-pty` only if it cannot load. For a clean CI checkout without an agent CLI, run `npm ci` then `npm run setup:native` before starting the hub.

Setup installs missing dependencies, detects the CLIs, and writes the local configuration. Restart Claude Code after setup if you use it. To open Silka's terminal UI:

```bash
npm run silka -- ui
```

To check your setup without running a model, start with the [local tests](#tests). `npm run smoke` is different: it asks each configured agent to create a file under `sandbox/` and shows the result.

### Setup options

```bash
npm run setup -- --workspace ~/code --workspace ~/work   # allowed folders (default: the repo's parent directory)
npm run setup -- --codex-model gpt-5.1-codex              # defaults to the model in ~/.codex/config.toml
npm run setup -- --opencode-model openrouter/qwen/qwen3-coder
npm run setup -- --policy read-only                      # read-only | workspace-write (default) | danger-full-access
npm run setup -- --scope project                         # user (default) | project | local
npm run setup -- --no-register --no-skill
npm run setup -- --no-bridge                             # direct stdio MCP, no bridge
npm run setup -- --connect all                           # bridge for Claude, Codex, Cursor, and OpenCode
```

You can rerun setup when you add an agent or want to change something. It preserves the folders and models you don't override with flags.

## Use from Claude Code

Try: “Delegate pagination for `/users` to Codex. Keep the API contract unchanged, run the integration tests, and tell me which files you changed.” The `delegar` skill teaches Claude when to delegate and how to scope a task.

| Tool | What it does |
|---|---|
| `codex_run` · `opencode_run` · `cursor_run` | Runs the task and waits for it to finish. Parameters: `prompt`, `workspace`, `timeoutSeconds`, `model`. |
| `agent_session_create` | Starts in the background and returns a `sessionId` immediately (up to five in parallel). |
| `agent_session_status` · `agent_session_logs` | Check status and, if something fails, read the log tail. |
| `agent_session_send` | Follows up in the same conversation, for example “run the tests and confirm.” |
| `agent_review` | Runs a read-only review and returns a `verdict` and `findings`. |

Give the worker four things: the **task, scope, deliverable, and a way to verify it**.

To watch agents live from another terminal, run `npx agent-rack watch`.

## Delegate by project alias and role

The restricted bridge accepts tasks by alias and role without exposing the hub, transcripts, arbitrary execution, shell tools, or merge tools. It reuses agent-rack sessions and the model routing in `.silka/routing.json`. The general bridge is unchanged. This works with any registered project.

1. Set up Silka on the computer that runs the agents and keep the hub on loopback.
2. Create one **local** file outside Git per client, for example `{"workspaces":{"api":"C:/projects/api","web":"C:/projects/web"}}`. Each root must exist and be listed in the hub's `allowedWorkspaces`. Do not put keys in this file.
3. In a client that can launch processes on that computer, register a **stdio** MCP server with command `node` and arguments `["/path/to/silka/src/silka/cli.mjs","delegation-mcp","/path/to/local-config.json"]`. Run it under your local account or through a connected, authenticated host. This does not publish a remote MCP server or install a ChatGPT cloud connector.

| Tool | Input | Result |
|---|---|---|
| `silka_delegate` | `workspace` or `projectSessionId` (optional), `role` (`plan`, `implement`, `review`), `task`, `access`, `acceptance`, `idempotencyKey` | Full ID, status, and selected agent. |
| `silka_delegation_status` | `sessionId`, `projectSessionId` (optional) | Status, turn, and, in terminal states, the worker's reported summary, files, tests, and blockers. This is not independent verification. `result` only appears in terminal states: `result.structured` is `true` only when the worker returned JSON with `summary`, `files`, `tests`, and `blockers` (`false` means the summary is worker prose or an error, not structured evidence), and `changes` (project tasks only) is read from Git. If the CLI exited with an error (`exit≠0`), the status is `failed` and the result is not parsed as success. |
| `silka_delegation_send` | `sessionId`, `projectSessionId` (optional), `text` | Continues the same conversation after the previous turn ends. |

After a disconnect, retry with **the same key and the same input**. Silka rejects the key if the input changes. If the hub did not confirm the first launch, Silka returns `E_LAUNCH_UNKNOWN` without retrying it. The shared launch registry makes the same request and key from another connector return the same session, mirrored into its local registry, without launching again. `E_NOT_SENT` (it never reached the hub) does allow retrying the same key; knowing someone else's `sessionId` does not adopt it: you still need your own entry or the project route. The key acts as a capability within the same root (anyone who knows the key and request can mirror the session); do not use trivial keys outside tests. Before using a different key, check whether the original attempt launched. The local registry stores the key-to-session mapping, not the prompt. Reopening the client does not stop the session. If the hub loses it or it expires, its status is `unavailable`; the connector does not reconstruct the conversation or switch agents automatically.

The connector only supports Codex configurations eligible by their command shape: the mode reaches the CLI in argv (and in resume as `-c sandbox_mode`), proven with the synthetic CLI; Codex itself enforces the sandbox and Silka does not attest to it. The `review` role requires `read-only`. Request `workspace-write` explicitly, and only within the hub's policy. For direct write delegation, register a dedicated worktree, because the connector uses the registered root. Within a project session, Silka creates a worktree for each task. If the role routes to a worker without a sandbox, the connector tries Codex or rejects the request. It does not merge, push, or open PRs automatically. The MCP process is local, and clients using the same local file share the connector's sessions, so give each client its own file. Isolation does not replace trust in the installed CLI or the host's network and file access policies.

The design follows three ideas from [Lauren Tan's P-Stack](https://github.com/cursor/plugins/blob/main/pstack/skills/poteto-mode/SKILL.md): give each task a verifiable acceptance criterion, keep bulky details in the session, and make retries safe. The test exercises the real transport. A worker's summary does not replace an independent check.

To verify the transport without a model or touching a running hub, use `node scripts/e2e-delegation.mjs`. It starts agent-rack on loopback with a synthetic CLI.

### Share a project session across clients

Claude Code and another client connected to the same computer can work on a Silka project without sharing a chat. Register the same Git root in each connector's local file. The aliases can differ. The root must be listed in the hub's `allowedWorkspaces`.

For example, save this **outside Git** as `C:/tools/config/silka-claude.json`:

```json
{"workspaces":{"demo":"C:/proyectos/demo"}}
```

From the project directory, register the connector for that checkout. This is separate from the general bridge and has its own name:

```bash
claude mcp add --transport stdio --scope local silka-proyectos -- node "C:/tools/silka/src/silka/cli.mjs" delegation-mcp "C:/tools/config/silka-claude.json"
```

Adjust the paths, then open Claude Code and use `/mcp` to check the connection. For a different scope, see the [Claude Code MCP configuration guide](https://code.claude.com/docs/en/mcp).

1. In Claude Code, ask “Open the demo project in Silka.” The call is `silka_project_open({workspace:"demo", name:"Demo Project"})`. Silka starts the hub if needed, records the originating MCP client, and pins the current commit. If the client knows its session ID, it can pass `sourceSessionId` to distinguish sessions with the same origin and name. Reopening the same identity keeps the original commit.
2. In Dot, with access to the host and the connector configured, look up `silka_project_find({name:"Demo Project"})`. Names are not IDs. If several results come back, use the origin and commit to pick the right one. Clients cannot discover or inspect sessions for checkouts they are not authorized to access.
3. Pass `projectSessionId` to `silka_delegate` instead of the workspace alias. Each task branches from the pinned commit into its own worktree. Silka does not copy untracked files or run the repository setup automatically. The original checkout can keep changing without affecting the pinned base. Worktree creation uses Git's shared metadata. `silka_delegate({projectSessionId:"<id>", role:"implement", task:"...", access:"workspace-write", acceptance:"...", idempotencyKey:"..."})`.
4. Use `silka_project_status({projectSessionId})` to list tasks. To check or continue a task from another authorized client, include both `projectSessionId` and `sessionId` in `silka_delegation_status` or `silka_delegation_send`. At completion, the status includes the agent summary alongside the branch, files, and change counts read from Git. `added`/`removed` count lines of tracked files against the pinned base (`git diff --numstat`); new untracked files appear in `files`/`fileCount` without adding lines. Keep the worktree while you still need to inspect the diff or continue the task.

Claude Code coordinates and workers run in their own worktrees using Codex's native sandbox. This flow does not publish the hub, merge branches, or open PRs. The tests exercise the local transport a connected computer would use. They do not establish a live connection to a cloud Dot client.

### Reply to a waiting worker

After a successful worker turn, observe it with `silka_run_observe`. Send the worker's question to `dot` with `silka_run_send`, using that terminal event as `replyTo`. If the project's configured watcher has message wakes enabled, GitHub receives only an opaque notification.

Reply with `silka_run_reply_worker({ eventId, text })` (or `silka project reply <eventId> --config <profile> "<text>"`), using the **question's** event ID. Silka records the answer in the run and resumes the same worker at the linked turn. `sent` means the hub accepted the reply, not that the next turn passed. `stale` means that the worker has already moved past that turn. If delivery is `dispatch_unknown`, inspect the worker's status; Silka will not send the same reply again automatically. No file is needed to carry the answer.

Accept a coordinator decision on a receipt with `silka_run_accept_decision({ runId, eventId, commentId, draftSha256, criterion, rationale?, reference?, verification? })`: it validates that the event is a runtime receipt in that run before writing anything, and acceptance is one-time per receipt — an identical replay returns the same acceptance event (`alreadyAccepted: true`), while a different payload is `E_CONFLICT`.
Acceptance is coordinator-side only: it launches no worker and queues no Dot wake (`queued: false`). The acceptance event appears in the run inbox, and `silka_run_evidence` for the receipt surfaces it additively as `decision: { state: 'accepted', eventId, commentId, draftSha256, criterion, … }`.

### Share a run: presence, roles, and takeover

Several users/agents can share one rack and its runs on this host. Be precise about what this is: a **single-host store with versioned claims**, not a CRDT/replication engine — presence heartbeats, per-run role grants, and the holder claim are additive tables/fields in the same `runs.json`, written one transaction at a time under the existing file lock. The run journal (inbox/events) remains the shared mission state; there is no second sync store, and multi-host replication stays future work. The tools:

- `silka_run_heartbeat_presence({ projectSessionId, runId?, participantId?, role?, meta?: { clientName?, cursor? } })` — a heartbeat row lives for a 60-second TTL (`PRESENCE_TTL_MS`, expiry from the store clock); `cursor` is an opaque bounded token surfaced verbatim, `clientName` defaults to the MCP client name when omitted. `silka_run_list_presence` returns only non-expired rows; a foreign project reports `unavailable` with no rows, while a foreign heartbeat write fails typed.
- `silka_run_grant({ runId, participantId, role })` / `silka_run_revoke_grant` / `silka_run_list_grants` — per-run roles `viewer < editor < coordinator < owner`: viewer reads (inbox/evidence/status) but sends/delegates are rejected `E_FORBIDDEN`; editor also sends and delegates; coordinator also accepts decisions, changes scheduler config, and selects variants; owner also grants/revokes and takes over.
- **Transitional rule:** a run with **no grants behaves exactly as before** (any project-authorized participant keeps today's rights — nobody is locked out by upgrading). The first grant act seeds its grantor as owner, and from then on non-granted participants are viewers. The last owner cannot be revoked.
- `silka_run_takeover({ runId, expectedHolderId? })` — compare-and-swap claim on the run's holder (`holderId`/`holderSince`), owner-only once grants exist. It succeeds when there is no holder, the holder expired by TTL, `expectedHolderId` matches the live holder, or the caller already holds it; otherwise it fails `E_HELD` ("held by X since T") and writes nothing. A transfer appends one `takeover:<prev>-><new>` event to the inbox. While a holder is live, non-holder **coordinator** actions (accept decision, scheduler config, variant selection) fail `E_HELD` — supervisor variant selection reports a `held` noop pass instead of advancing — while ordinary editor sends still work.

Identity provenance is recorded, not wished into existence: authorization always uses the **session actor** (the connector identity through MCP, the instance actor in library use). A `participantId` argument is a claimed display identity stored beside the actor (`selfAsserted: true` when they differ, or when no actor is configured); it never grants rights by itself, and grants name the grantee's *effective* id (their actor). Through one MCP connector, clients therefore share the connector's rights — per-client proof stronger than that is future work, as is treating `cursor` as anything but opaque passthrough.

### Supervise a checkpoint mission

Run one mission supervisor per run with `silka project watch-mission --config <profile> [--once]`. The profile carries `runCompletion` plus `mission: {runId, checkpoints:[{task, acceptance, role?, access?, workspace?}]}`. Each pass derives the next action from durable state only (inbox receipts/decisions, follow-up rows, delivery records), so a restarted supervisor continues safely:

Both watcher loops (`watch-mission` and `watch-runs`) are event-driven: after the initial pass they idle with zero passes until the run store changes. The watcher process holds no store instance — it spawns the bridge that owns the store — so the wake signal is `fs.watch` on the local `runs.json` (one watch, debounced), which covers that same-host topology. A labeled safety-net poll every 30s remains as a fallback only (its cost is printed at watcher startup); when a fallback pass finds work the event wake missed, it is marked (`watch.fallback_pickup` telemetry / a stderr line). Co-located library use can instead subscribe to store commits in-process (`createPersistentRuns(...).subscribe(...)` / `onChange`, fired after the durable write). Known residual: a hub worker finishing writes nothing to the store until an `observe` pass runs, so that transition is discovered on the next store mutation or the 30s safety net.

Telemetry is opt-in JSONL (`--telemetry <file>` on `watch-mission`): one sanitized lifecycle event per line (`run.*`, `publish.*`, `supervisor.pass`, `watch.fallback_pickup`) carrying ids, durations and outcome/error codes only — never task or message bodies. Render a capture as a static, dependency-free trace page (flame-style per-run timeline, `supervisor.pass` parent frames where derivable; no server, no network) with `node evals/perf/trace-view.mjs <telemetry.jsonl|-> <traces.html>`; traces over 200 steps collapse into expandable `<details>` sections.

### Rack dashboard (web)

`silka rack --html <file> --config <file>` writes a static, self-contained HTML dashboard from the current rack snapshot (inline CSS, no scripts or external assets); it is point-in-time — a `file://` page cannot refresh itself beyond a meta-refresh reload of the file. `silka rack serve --config <file> [--port <n>] [--interval <ms>]` serves the same page on loopback only (`127.0.0.1`), regenerating the snapshot on every request (`/`, `/healthz`, `/snapshot.json`).
The dashboard is read-only, and loopback is its trust boundary: any local process can read those routes, including run and receipt ids in `/snapshot.json` — the same boundary as the local run-store files. Reported tokens are shown only when a receipt reported them; unreported tokens render as `unmeasurable`, never `0`.

| Derived state | Pass action | Resulting state |
|---|---|---|
| No delegation yet, or decision accepted | Delegate next checkpoint (deterministic idempotency key `mission:<runId>:cp:<i>`) | `waiting-worker` / `advanced` |
| Delegated, worker still running | Nothing | `waiting-worker` (noop) |
| Worker done, receipt not yet published | Publish via the run follow-up path, exactly once | `published` |
| Published, no coordinator decision yet | Nothing; the supervisor never fabricates or polls for a decision | `waiting-decision` (noop) |
| Final checkpoint published | Read the recorded verification of that exact artifact (`silka verify` by default) | `complete`, `needs-correction` on failure (no silent retry), or `waiting-verification` while nobody has checked it |

### Let your agent set up Silka + Persistent Runs + Dot

Want a notification? Tell Dot **once**: "Listen for Silka messages on `owner/repo#PR`." Use an open PR you control. Wait until Dot confirms that it's listening before running the setup below. Skip GitHub entirely if you only want local runs.

Paste this into the coding agent already working in your project:

```text
Set up Silka and Persistent Runs for this project. Keep my local changes.
Use owner/repo#PR for Dot notifications, or skip notifications if I didn't give you a PR.
Reuse the existing hub and project. Leave Silka running and tell me what's ready.
Don't start a worker yet or ask me to copy IDs.
```

For the setup agent: enable Persistent Runs in the private connector profile and open or find the authorized project. If a PR was supplied, configure the same project and PR in `runCompletion` with `wakeOnMessages: true`, reconnect the MCP client, and ensure one `silka project watch-runs --config <profile>` is running. Call `silka_run_setup({projectSessionId})`. Silka saves the setup run and queues the ready notice; don't draft a message or post a comment yourself.

After setup, tell **Dot**: "Use Silka to work on this project." Dot can use `silka_project_find` and `silka_run_find_setup` without replaying the notice. Dot needs access to the host's authorized Silka connector. A PR comment wakes Dot if listening; it doesn't provide host access, check which worker is installed, or authorize any work. The setup chat isn't a worker session. [Advanced setup and recovery](docs/adr/0017-recoverable-run-followup.md#setup).

## Three ways to use Silka

### Claude as coordinator

Claude Code points its `agent-rack` MCP server at `silka bridge`. Ask Claude to delegate a task and the session runs on the shared hub:

```text
Delegate this to OpenCode in the current repo: reply with just "ok".
```

### Terminal UI mode

Open a separate terminal to manage the same sessions and see who started them:

```bash
npm run silka -- ui
```

### Agent-to-agent bridge

Codex, Cursor, and OpenCode can use the same hub. When an agent starts another agent, the UI nests the child session below its parent. `SILKA_MAX_DEPTH` (default 1, SEC-15) limits the chain. At 1, an agent started by Silka cannot launch another agent. At 2, the first-level worker can delegate once, but its child cannot.

```bash
npm run silka -- connect all
npm run silka -- disconnect codex
```

`connect claude` replaces agent-rack's standalone stdio registration. Setup does this by default; `--no-bridge` skips it and `--connect all` registers all four clients.

## Terminal UI

Silka starts the agent-rack SSE hub and lets you manage several sessions from the terminal.

```bash
npm run silka -- hub
npm run silka -- ls
npm run silka -- run opencode "reply with only: ok" --model opencode/hy4-flash-free --workspace .
npm run silka -- send <id> "reply with only: two"
npm run silka -- send <id> "leave README.md unchanged" --now
npm run silka -- steer <id> "leave README.md unchanged"
npm run silka -- note <id> "review the diff before accepting"
npm run silka -- ui
npm run silka -- mcp
npm run silka -- bridge
npm run silka -- connect codex
```

`hub` reads `agent-rack.config.json` and listens on `http://127.0.0.1:8987/sse` unless the config specifies another `port`. If a hub already has a valid token and PID, the command reports that and exits without error.

`send` queues a message. `send --now` (also called `steer`) interrupts the turn and resumes the same conversation. The agent releases the current tool within 10 seconds and receives your message along with anything already queued. `note` saves a note in `~/.config/silka/notes.jsonl`. The `mcp` command exposes `silka_notes` so the coordinator can read it.

The UI header shows the hub port, whether the hub is up, and the session count. The UI uses the alternate screen and restores the terminal on exit; set `SILKA_NO_FULLSCREEN=1` to keep it in scrollback. Use ↑/↓ to select a session. Each row shows the status, agent, origin, elapsed time, and whether it has queued messages (`Q`) or notes (`N`). Child sessions appear below their parent.

In the chat pane, Enter queues a message and Ctrl+Enter or Alt+Enter sends it now. Select a queued message with ↑ and remove it with Esc. Use PgUp/PgDn, Home/End, or the mouse wheel to scroll; the header counts interruptions. Press `n` to create a session (arrow keys to select an agent, optional model, Enter for a new line in the prompt, Ctrl+S to submit), `m` to add a note, `c` to cancel with confirmation, `?` for help, or `q` to quit. If the hub is down, the UI tells you to run `silka hub`.

`bridge` is the stdio MCP server that exposes the hub's tools plus `silka_notes`, `silka_state`, `silka_changes`, `silka_decide`, and `silka_decisions`. If the hub is not running, the bridge starts it separately and waits. `connect` and `disconnect` manage the bridge registration under the name `agent-rack`.

Press `e` to open the selected session's workspace state: branch, HEAD, tasks, files, conflicts, and decisions. When two active tasks touch the same file, the UI flags the row with `!` and leaves a note for the coordinator.

## Workspace recipe (`silka.json`)

Commit a `silka.json` at the repository root to define how each task's worktree is set up, run, and archived. Without it, Silka uses its default behavior.

```json
{
  "setup": { "win": "npm ci", "posix": "npm ci" },
  "run": { "dev": "npm run dev -- --port ${SILKA_PORT}" },
  "archive": "node scripts/limpiar-tarea.mjs",
  "copy": ["config/dev.local.json"],
  "ports": 10,
  "runMode": "concurrent",
  "shell": "pwsh"
}
```

- Set `"automaticMemory": false` to skip automatic memory context, built-in advice and failure learning for this workspace. Explicit decisions, memory commands and notes remain available. The default is unchanged.
- `ports` sets the size of each task's contiguous port range (default 10). `SILKA_PORT` is the first port.
- `copy` and `.worktreeinclude` list untracked files to copy into the worktree. The secret denylist blocks `.env*` by default except for `.env.example`. To copy `.env.local`, list that exact name in `"copy": [".env.local"]` or on its own line in `.worktreeinclude`. An exact entry can override the `.env*` pattern, but never `.env.production`, `.env.*.production`, `*.pem`, `*.key`, `id_*`, `~/.ssh`, or paths outside the repository. A glob such as `.env*` is not an exact entry.
- Silka passes `SILKA_PORT`, `SILKA_WORKSPACE_PATH`, `SILKA_ROOT_PATH`, `SILKA_WORKSPACE_NAME`, `SILKA_TASK_ID`, and `SILKA_DEFAULT_BRANCH` to the setup, run, verify, and archive hooks and to the agent.
- `runMode: "exclusive"` allows at most one active run per repository.
- `shell` accepts `pwsh`, `cmd`, or `bash` (Git Bash). Silka substitutes `${NAME}` before launching the shell.

```bash
silka workspace run <task> dev      # start the "dev" run in the worktree
silka workspace ls <task>           # list the task's runs and whether they are active
silka workspace stop <task> [dev]   # stop the process tree
silka workspace archive <task>      # stop runs, execute the archive hook, and remove the worktree
```

In Code Mode, use `silka.workspace.run(taskId, name)`, `.stop(taskId, name?)`, `.runs(taskId)`, and `.archive(taskId)`. A task can call these only for itself (SEC-16).

## Agent templates (local registry)

A template is a declarative `silka-template.json` (`schema`, `name`, `version`, `description`, optional `recipe` in the `silka.json` shape, `routing` in the `.silka/routing.json` shape, `skills` refs under `.silka/skills/<role>/`, `requires`) — installation writes files and never executes template content. Publish stamps sha256 hashes (canonical JSON for the template, raw bytes per skill) into a directory registry; install verifies all hashes before writing, refuses differing files without `--force`, and is idempotent (latest numeric version when none is given).

```bash
silka template publish <dir> --registry <dir> [--actor <name>] [--key <priv.pem>] [--keyring <ring.json>]
silka template install <name>[@<version>] --registry <dir> --target <dir> [--force] [--keyring <ring.json>] [--require-signature]
silka template list --registry <dir>
silka template keygen --out <keydir>   # signing-private.pem (0600) + signing-public.pem; Windows modes are best-effort (NTFS ACLs not tightened)
silka template sign <registry>/<name>/<version> --key <priv.pem> [--keyring <ring.json>]
npm run pack:check   # packs twice, asserts identical file list + per-file sha256, runs packaged --help
```

Signing: Ed25519 over the canonical manifest without its signature block; a key's fingerprint is sha256 of its DER SPKI public key, and trust is exactly the keys in your `--keyring` JSON file. Install verifies the signature before hashes/writes whenever `--require-signature`/`--keyring` is given or the manifest is signed; unsigned manifests keep hash-only installs (still the default today). Revocation: set `"revoked": true` on a keyring entry — revoked keys never verify. Passphrase-protected keys are not supported yet.

## Shared state

For each turn that passes through the shim, Silka records which agent worked, its starting commit, and which files it touched in `<workspace>/.silka/`. `tasks.json` stores the session, origin, branch, base commit, start and end times, status, and a one-line summary. The file list comes from comparing `git status --porcelain` and file hashes at the start and end. If another agent was working in the same tree, affected files are marked as ambiguous. `decisions.jsonl` stores decisions with their author, date, session, and text.

At the start of a turn, the shim prepends up to 15 lines of project state: the branch and HEAD, other agents' changes over the past two hours, active tasks, and the last three decisions. If the prompt contains the same heading, the shim escapes it so it cannot replace the real block. It marks tasks without changed files as unchanged and shows a minimal block outside Git. The block does not include file contents.

The bridge exposes the same state:

| Tool | What it does |
|---|---|
| `silka_state({workspace})` | Returns a compact summary. |
| `silka_changes({workspace, since?})` | Returns changes since an ISO timestamp (defaults to two hours ago). |
| `silka_decide({workspace, text})` | Records a decision. |
| `silka_decisions({workspace, limit})` | Reads the latest decisions. |

Codex can forward `SILKA_DEPTH` and `SILKA_AGENT` to MCP servers through `env_vars` in `~/.codex/config.toml`. `silka connect codex` adds that setting if it is missing. Cursor and OpenCode only accept fixed variables (`--env` / `env`), not values inherited from the parent process. If the variable does not arrive, the bridge uses the active session for the same agent and workspace, records `parentSessionId` and `depth = parent depth + 1`, and nests the session in the UI.

## Graphify (optional)

[Graphify](https://github.com/graphify-labs/graphify) (`pip install graphifyy`) builds a graph of the repository. Silka's state tracking, bridge, and UI work without it. `silka graph status` reports whether it is installed.

```bash
pip install --user graphifyy
npm run silka -- graph status .
npm run silka -- graph build .
npm run silka -- connect claude --with-graph
```

`graph build` runs `graphify extract <workspace> --code-only` (AST extraction, no API call) and writes `graphify-out/graph.json`. If that file exists, the state block adds its path and lists the `query_graph`, `get_node`, and `get_neighbors` tools. `--with-graph` registers `graphify-mcp <graph.json>` with that client.

## How it works

- [`shims/agent-shim.mjs`](shims/agent-shim.mjs) adapts the agent CLIs:
  - **Codex:** Runs `codex exec --json`. The shim writes the thread and final message to stdout and sends progress to stderr (for example, `→ mcp agent-rack.opencode_run` and `→ $ cmd`), keeping raw JSON out of the summary.
  - **OpenCode:** Reads `opencode run --format json` line by line and translates it to Claude Code's JSON format. It passes the working directory because OpenCode resolves relative paths against the Git repository root.
  - **Cursor:** Reads `cursor-agent -p --output-format stream-json --stream-partial-output --trust` line by line. It translates `--permission-mode plan` to `--mode plan`. For `workspace-write`, macOS and Linux use `--sandbox enabled --force`. On Windows, Cursor has no sandbox and uses `--force`; set `SILKA_CURSOR_FORCE=0` to restrict Cursor to what `~/.cursor/cli-config.json` allows.
  - **Live progress:** Cursor and OpenCode write each step to stderr as it happens. Stdout contains the final `{"type":"result",...}` line so the coordinator receives a short summary.
  - On Windows, the shim reads npm's `.cmd` launcher on PATH to find the real `.exe` or `.js`. This preserves prompts with newlines, quotes, `&`, and `%`, even if an update moves the CLI.
  - The last run's raw output is stored in `~/.config/silka/logs/last-<agent>.log` (the preceding run in `.1`), with tokens redacted. The logs stay outside the repository.
- Setup generates `agent-rack.config.json` with absolute local paths. Git ignores it; see [`agent-rack.config.example.json`](agent-rack.config.example.json) for an example.
- `.npmrc` keeps dependency lifecycle scripts disabled by default. On Linux, setup probes the `node-pty` used by agent-rack and selectively rebuilds that package when needed; it does not enable other dependency scripts.

## Diagnostics: `silka doctor`

`silka doctor` checks Node, agent-rack and its config, the allowed worktree directory, running hubs and bridges, agent CLIs, orphaned worktrees, registered repositories, and the size of notes and logs. It explains what's wrong and how to fix it without making changes itself.

```bash
npm run -s silka -- doctor          # terminal output
npm run -s silka -- doctor --json   # JSON for the coordinator; exits with code 1 if any check fails
```

## Configuration, models, skills, and review

Routing rules and skills live in the repository. Client registration, machine-local config, and logs are stored separately.

| Purpose | Command | File |
|---|---|---|
| Preview Silka config (`--apply` writes only to Silka's config directory) | `silka setup [--apply]` | `~/.config/silka/` |
| Route models by role (planning, implementation, review) and task size | `silka routing show` | `.silka/routing.json` |
| List size-capped skills injected by role (implementer, reviewer, verifier) | `silka skills ls` | `.silka/skills/<role>/*.md` |
| Record and read scoped project decisions, lessons, and preferences | `silka memory add\|ls` | `.silka/decisions.jsonl` |
| List bounded automatic reviews before items reach the inbox (off by default) | `silka review ls` | `.silka/review.json` with `"enabled": true` |

Automatic review uses a separate agent that sees the diff and task spec but cannot write to the worktree. A serious finding marks the item as high risk; approval waits for the review to finish.

By default, Silka-launched agents cannot launch other agents or see other tasks, and they do not receive `.env` files, keys, or `~/.ssh` (see [Security](#security)).

## Tests

```bash
npm test                       # Silka test suite
node scripts/e2e-delegation.mjs # real local hub and synthetic CLI, no inference
npm run evals:smoke            # short evaluation with a fake model
```

The delegation test covers transport, resume, and worktrees. It does not replace a run with a real CLI or establish that the OS sandbox prevents writes outside the worktree. `npm run e2e:worktree` tests the workflow with a real agent and requires a configured CLI.

### Evals

`evals/` contains a small quality suite that exits with code 1 if it falls below a minimum accuracy threshold, so it can serve as a merge gate. By default it uses a fake model, needs no network, and incurs no inference cost.

```bash
npm run evals           # full suite
npm run evals:smoke     # subset used to gate pull requests
```

See [the eval docs](docs/evals.md) for what's implemented and what's planned. For the separate coordinator token benchmark, see [the benchmark docs](docs/benchmarks/README.md).

## Troubleshooting

| Symptom | Fix |
|---|---|
| `The 'X' model is not supported when using Codex with a ChatGPT account` | `npm run setup -- --codex-model <supported model>` (for example, `gpt-6.1-sol`). |
| OpenCode: `API key has expired` or `requires more credits` | Run `opencode auth login` or choose a different model with `--opencode-model`. |
| OpenCode: `OpenCode X or newer is required to use the free tier` | Run `npm i -g @opencode/cli@latest`. |
| OpenCode 2 writes outside the worktree | Version 2 allows it by default and version 1 did not. Put `"*": "ask"` first in `permission.external_directory` of your `opencode.json`. |
| Cursor: `Authentication required` | Run `cursor-agent login`. |
| A task stalls because the model is rate-limited | Lower `timeoutSeconds` or switch models. Check `~/.config/silka/logs/`. |
| `workspace ... not allowed` | Add the folder with `npm run setup -- --workspace <dir>`. |

## Security

The default policy is `workspace-write`. Codex applies it through its sandbox. A Git worktree separates branches and changes, but is not a sandbox. Effective protection for the other CLIs depends on the client and platform.

### Cursor policies

| Policy | Cursor behavior |
|---|---|
| `read-only` | Uses `--mode plan`, with no writes and no `--force`. |
| `workspace-write` | macOS/Linux: `--sandbox enabled --force` (Cursor's sandbox). Windows: `--force` without a sandbox, because headless Cursor rejects commands outside its allowlist (by default, only `ls`). Set `SILKA_CURSOR_FORCE=0` to disable it. |
| `danger-full-access` | Adds `--force` (auto-approval). If the turn requests `--permission-mode plan`, `--mode plan` takes precedence and `--force` is not used. |

- Agents can only work inside `allowedWorkspaces`. The bridge rejects workspaces that contain `..` or are outside the allowlist.
- agent-rack removes environment variables that look like secrets before launching an agent. Each CLI uses its own login.

## License

MIT. [agent-rack](https://github.com/lakpriya1s/agent-rack), a dependency, is also MIT-licensed. The original design proposal is in [`docs/project-proposal.md`](docs/project-proposal.md).

## Experimental durable launches

Start the local hub and the project's MCP connector with `SILKA_DURABLE_LAUNCH=1`. The hub must use authenticated loopback transport. This is an opt-in path for new tasks linked to a Persistent Run. It does not change existing sessions, their permissions, or the task prompt.

- **Launch not recorded**: the worker has not crossed the dispatch boundary. Resubmit the *same* request and idempotency key; Rack can start it once.
- **Session available**: Silka returns the existing session ID. Continue monitoring it, rather than creating a new worker.
- **Interrupted**: the launch identity survived, but a restarted hub no longer holds the live session. Silka preserves the ID, does not claim completion, and does not start another worker. Review the isolated worktree before deciding whether to issue new work.
- **Unknown**: older attempts without a durable identity cannot be reconciled by guessing. Silka leaves them untouched.

The receipt stores an operation binding and session ID, not chat, results or credentials. The check covers process crashes. It is not a guarantee against filesystem loss or against losing the live worker when the hub dies.

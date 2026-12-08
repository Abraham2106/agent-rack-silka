# Silka (agent-rack-silka)

Silka orchestrates Agent Rack. Claude or another manager delegates coding work to Codex, Cursor, and OpenCode in isolated Git worktrees. Silka runs its own verification commands, presents review cards, and merges through a single-writer queue. Windows is a first-class platform. Use English for repository changes and respond in the user's language.

## Repository map

- `src/silka/`: CLI (`cli.mjs`), hub and supervisors (`hub.mjs`, `tasks/supervisor.mjs`, `merge/`), tasks and worktrees (`tasks/`), Code Mode (`codemode/`, contract in `codemode/silka.d.ts`), and terminal UI (`ui.mjs`, `ui/`).
- Specs: `openspec/specs/` is the source of truth; proposals live in `openspec/changes/`. See `docs/adr/` for decisions, `docs/bugs/` for bugs and lessons, and `docs/plan/` for plans.
- Task worktrees are outside the repository, in `%LOCALAPPDATA%\silka\wt\<repo>-<hash>\<id>`.
- Silka configuration and logs live in `~/.config/silka/` (`hub.log`, `task-repos.json`). Task state: `.silka/tasks-v1/tasks.json`.

## Commands

- Tests: `npm test` runs `test/*.test.mjs`, isolated from user configuration by `test/setup-env.mjs`.
- Live task-cycle test (real Agent Rack and agent session): `npm run e2e:worktree`.
- Strict OpenSpec validation: `npm run spec:validate`.
- Hub: `node src/silka/cli.mjs hub`. TUI: `node src/silka/cli.mjs ui`. Sessions: `node src/silka/cli.mjs ls`.

## Working on Silka

- For changes to task worktrees, setup, supervisors, the hub, or Agent Rack configuration, distinguish synthetic coverage from the live `npm run e2e:worktree` test. Fixtures do not cover all real restarts, timing, `allowedWorkspaces`, or the five-session cap. Say what was actually run.
- Until a stable version is tagged, make Silka platform fixes directly rather than delegating development of Silka to Silka itself.
- On Windows, detach the `node_modules` junction before removing a worktree. Verify the main checkout's dependencies remain intact; never use a recursive removal on the junction. Preserve literal backslashes when writing JavaScript.
- Before launching tasks, check that exactly one hub is active and that it and the MCP bridge are running the intended revision.
- Summarize long logs, lists, and notes. Read or quote the full content only when needed.
- Use one focused commit per change, explain why in English, and do not bypass hooks. Push only when requested. Keep personal paths and data out of this public repository.
- Do not edit the user's Agent Rack configuration. The hub generates a separate effective configuration.

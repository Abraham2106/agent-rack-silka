# Silka

- `openspec/specs/` is the source of truth; proposals live in `openspec/changes/`.
- Pointers, not lists: `package.json` scripts; `node src/silka/cli.mjs --help`; `silka doctor --json`.
- Distinguish synthetic fixtures from the live `npm run e2e:worktree` run, and say what you actually ran (fixtures miss restarts, timing, `allowedWorkspaces`, caps).
- Before launching tasks, confirm exactly one hub/bridge runs the intended revision; `silka doctor --json` reports hub/bridge/CLI health.
- Until a stable `v*.*.*` tag exists (none yet — check `git tag`), fix Silka directly; do not delegate Silka to itself.
- Summarize long logs in one line; quote fully only if needed.
- Windows: detach a worktree's `node_modules` junction non-recursively before a hand-run `git worktree remove` — Silka-mediated removal already does this safely. Preserve literal backslashes in JS strings.
- Don't edit the user's Agent Rack config: the hub generates its own effective config.
- Keep personal paths and credentials out of tracked files; `test/repo-hygiene.test.mjs` guards this mechanically.
- One focused commit per change, explain why in English, don't bypass hooks, push only when requested.

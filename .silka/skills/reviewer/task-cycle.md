---
role: reviewer
scope: src/silka/
---
# Review task-cycle changes

- Unit tests use fake hubs. For changes to worktrees, setup, supervisors, the hub, or Agent Rack configuration, confirm whether `npm run e2e:worktree` also ran.
- If the live test did not run, say so in the report.
- Check that only one hub is active and that tests do not touch `~/.config/silka`.

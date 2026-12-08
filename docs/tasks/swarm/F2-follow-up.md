F2 review: the pieces are well and tested, but the main flow is not connected. Complete this in the same worktree:

1. `launch` con `isolate: 'worktree'` should, in addition to creating the task and its worktree, **start the officer's session** in the hub with `workspace = worktreePath` (using the agent and the task model). `sessionId` in the task and goes to "working."
2. **Task supervisor** running within `silka hub`, as does the tail dispatcher (see `src/silka/dispatch.mjs` and how `hub.mjs` starts it). When the session of a task "working" ends:
   - corre `verify` en su worktree;
   - genera la ficha;
   - move to "review list" or "repairing."
   It must be idempotent: if the hub is reinitiated, it will return without double checking.
   Add `silka task verify <id>` to shoot it by hand.
3. **SEC-06, hueco de seguridad**: `emptyHooksDir` is inside the repo (`.silka/empty-hooks`) and an agent can write there a hole that the hub would run. `silkaConfigDir()` (outside of the repo) and, before each use, verify that it is empty and erase what is.
4. **SEC-07**: adds a test to show that `verify` only execute the declared commands in the task, even if the agent's output suggests others.
5. NFR-DISK-01: Notify (does not block) if living worktrees exceeds `maxConcurrentTasks` + ready tasks.

Point to point test in `test/tasks.test.mjs`:
- `launch` with a fake hub that simulates a session that writes files in the worktree and ends;
- The supervisor detects the end, runs `verify` and leaves the tab with the correct files.

Run `npm test` and respond in 8 lines or less with the REAL result.

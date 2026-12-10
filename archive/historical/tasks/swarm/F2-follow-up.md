F2 review: the pieces are well and tested, but the main flow is not connected. Complete this in the same worktree:

1. `launch` with `isolate: 'worktree'` should, besides creating the task and its worktree, **start the agent session** in the hub with `workspace = worktreePath` (using the task's agent and model). Store `sessionId` on the task and move it to "working."
2. **Task supervisor** running within `silka hub`, like the queue dispatcher (see `src/silka/dispatch.mjs` and how `hub.mjs` starts it). When the session of a task "working" ends:
   - runs `verify` in its worktree;
   - builds the card;
   - move to "review list" or "repairing."
   It must be idempotent: if the hub restarts, it resumes without double-verifying.
   Add `silka task verify <id>` to trigger it manually.
3. **SEC-06, security hole**: `emptyHooksDir` is inside the repo (`.silka/empty-hooks`) and an agent can write a hook there that the hub would run. Use `silkaConfigDir()` (outside the repo) and, before each use, verify it is empty and erase whatever is there.
4. **SEC-07**: adds a test showing that `verify` only executes the task's declared commands, even if the agent's output suggests others.
5. NFR-DISK-01: Notify (does not block) if living worktrees exceeds `maxConcurrentTasks` + ready tasks.

End-to-end test in `test/tasks.test.mjs`:
- `launch` with a fake hub that simulates a session that writes files in the worktree and ends;
- The supervisor detects the end, runs `verify` and leaves the card with the correct files.

Run `npm test` and respond in 8 lines or less with the REAL result.

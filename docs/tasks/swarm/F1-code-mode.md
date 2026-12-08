Task F1: implement Code Mode (`silka_search` and `silka_execute`) on the Silka bridge.

Source of truth: `docs/specs/features/F1-code-mode.md` (FR-CM-01…09, SEC-01…05, and tests), `docs/adr/0003-code-mode.md`, `docs/adr/0004-node-permission-sandbox.md`, and `docs/specs/silka-v1.md` §3.1 (API surface).

Scope:
- New `src/silka/codemode/` module with:
  - `silka.d.ts` (la API tipada, versionada con semver);
  - the search for signatures for `silka_search`;
  - el runner del sandbox (child `node --permission` process without `--allow-*`, plus a resolution hook that denies `net`, `http`, `https`, `http2`, `tls`, `dgram`, `dns`, `child_process`, `worker_threads`, `cluster`, `vm`, `inspector`, and `module`, y elimina `fetch`, `WebSocket`, `EventSource` y `process.binding`);
  - the IPC channel with case validation;
  - the reference output warehouse (`out:<id>`, untruncated).
- In `src/silka/bridge.mjs`: add the two tools. Current tools remain the same (FR-CM-07). Each API call passes through the existing bridge policy (workplaces, depth, white list).
- API v1 mapped to what already exists in the hub: `launch`, `wait`, `waitAll`, `status`, `get`, `send`, `cancel`, `state.*` y `agents.list` / `models`. The F2-F5 thing that still doesn't exist (`card`, `review.*`, `merge.*`, `agents.stats`) goes on the API but responds `E_NOT_IMPLEMENTED` con un mensaje claro.
- Limits: SEC-03 (time, heap, called IPC, size). Long waiting is resolved in the hub, not in the sandbox (FR-CM-06).
- `test/codemode.test.mjs` tests (`node:test`, without new dependencies); add it to `test` script:
  - T-SEC-01... 07: each escape path fails with its typed error;
  - T-CM-03: large output → reference, and `get` returns it identical;
  - a simple run against a fake hub (stub) that launches 2 tasks and returns a summary.
- It measures and reports NFR-TOK-01 in an approximate way: size in tokens (characters / 4) of the current tool definitions against the 2 new, and of a simulated 5-task batch via MCP tools against a `silka_execute` call.

Reglas:
- It works alone in this directory (it is a git worktree in the `swarm/f1` branch). Do not commit or change branches.
- No toques `src/silka/lock.mjs`, `interrupt.mjs`, `models.mjs` ni `connect.mjs` (los trabaja otro agente).
- Do not turn off or reboot the hub of port 8987, or kill processes not that you have not launched.
- `npm test` y `node --check` deben pasar.

When finished it responds in 10 lines or less: files, which test covers each SEC control, the approximate measurement of tokens and what was left as `E_NOT_IMPLEMENTED`.

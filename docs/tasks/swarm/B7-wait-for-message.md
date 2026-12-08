Task B7: `silka.wait` / `waitAll` from Code Mode return `lastMessage` empty after an empty `silka.send` (resumed session) and sometimes also in the first shift of Cursor, although the agent did respond.

Find out where the result of wait/waitAll (src/silka/codemode/ and what you use from agent-rack o del shim `shims/agent-shim.mjs`) and correct to return the last text message from the agent **of the most recent shift** (not a previous or empty shift), taken from the session events. If the shift ended without text, return `lastMessage: ''` con `noText: true` rather than omit it. `turn` (shift number) to the result. silka.d.ts without changing the larger version.

Play only what is necessary for wait/waitAll and the armed of its result. `test/codemode.test.mjs` tests with a false hub: first shift, resumed shift after send, text-free shift, and Cursor stream-json events fragmented in several deltas.

Rules: Solo works in this worktree (`swarm/b7` branch), without any commitment or branch change. Run `npm test` and `node --check`; if the terminal fails, say it. Do not touch the hub of port 8987. Finish with a final message of 5 lines or less with the REAL result.

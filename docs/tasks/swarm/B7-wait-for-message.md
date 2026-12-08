Task B7: `silka.wait` / `waitAll` from Code Mode return `lastMessage` empty after an empty `silka.send` (resumed session) and sometimes also in Cursor's first turn, although the agent did respond.

Find out where the result of wait/waitAll (src/silka/codemode/ and what you use from agent-rack or the shim `shims/agent-shim.mjs`) and fix it to return the agent's last text message **from the most recent turn** (not a previous or empty turn), taken from session events. If the turn ended with no text, return `lastMessage: ''` with `noText: true` rather than omitting it. Add `turn` (turn number) to the result. silka.d.ts without changing the larger version.

Touch only what is necessary for wait/waitAll and how its result is assembled. `test/codemode.test.mjs` tests with a fake hub: first turn, resumed turn after send, text-free turn, and Cursor stream-json events fragmented across several deltas.

Rules: Work only in this worktree (`swarm/b7` branch), without committing or changing branches. Run `npm test` and `node --check`; if the terminal fails, say it. Do not touch the hub of port 8987. Finish with a final message of 5 lines or less with the REAL result.

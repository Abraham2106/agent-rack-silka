# ADR-06: Observe an existing OpenCode session without delegating it

**Status:** proposed.

## Context and decision

Opening a Silka project from OpenCode does not register an execution in Rack. A project, a run and a runtime session are separate identities. Observe the OpenCode desktop V2 or legacy V1 runtime through its private loopback API, behind the existing Runs observer, rather than minting a Rack task, reading an internal SQLite database, or accepting a participant's self-reported completion.

The turn key is (project ID, OpenCode session ID, exact user message ID). Match the runtime session's canonical working directory to the authorized project root. Never infer completion from idle status alone: require a persisted end-of-execution marker after the exact V2 user message, or a terminal assistant reply to the exact V1 user message. A tool step is not a terminal reply. Only runtime metadata enters the receipt; exit code stays null and verification stays not_verified. Delivery reuses the same opaque event and state file, independent of the runtime.

## Critique and limits

If a session does not expose a reachable OpenCode API, Silka does not guess ports, start another agent, or claim it observed anything. Resume the same session ID on a loopback-enabled OpenCode server if needed. Keep that server authenticated when supported. The adapter uses a bounded recent history window and rejects unsupported responses rather than guessing. Long tool chains still work as long as the user message remains in that window. This is observed execution, not a quality check or a claim that background child jobs are done.

No new scheduling protocol, prompt template or worker permission. The runtime owner opts in locally; Rack-only clients retain the original schema. If the bounded read is costly in practice, prefer runtime execution events with durable cursors when supported rather than accumulating special cases in the agent prompt.

## Protocol and acceptance

1. Add `"openCodeUrl": "http://127.0.0.1:4096"` beside `"persistentRuns": true` in the private MCP profile; reopen the connector. Use the actual OpenCode server port and same session. For a password-protected server, the connector obtains `OPENCODE_SERVER_PASSWORD` and optional `OPENCODE_SERVER_USERNAME` from its environment, never from an MCP tool argument.
2. With the listener armed for the authorized PR, invoke `silka project watch-completion <projectId> <ses_id> --message <msg_id> --config <profile> --run <runId> --repo <owner/repo> --pr <n> --state <private-file>`. The message ID is the exact **user** message in this session's API history, not an assistant message, ordinal or display name. Do not send the history to GitHub.
3. A successful test resolves the emitted event ID to an OpenCode receipt with the same session and message. Busy, mismatched, or intermediate tool-only results must not emit a marker. A retry with the same state must not duplicate the comment. A wake from GitHub must be verified separately from local observation.

Source: [OpenCode API and server documentation](https://opencode.ai/docs/server/).

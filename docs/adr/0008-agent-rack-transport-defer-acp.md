# ADR-0008: Keep agent-rack as the v1 transport and defer ACP

- Status: Accepted
- Date: 2026-11-21

## Context
Today the agents are handled with agent-rack 0.12.1 more own adapters (`agent-shim`). They are fragile: patches for Windows, routes that change with each update, and cannot resume a cancelled session. ACP (Agent Client Protocol, Apache 2.0) is a standard adopted by Claude Code, Codex and Gemini CLI, among others, that could replace them.

## Decision
v1 keeps the existing transport. F1-F5 functionalities are built on their own interfaces (`SessionPort`: create, send, interrupt, state, events) that agent-rack is now implementing plus the shim. Migrating to ACP will be a future ADR, when:
- the current adapters break again, or
- something that only ACP gives (live sessions, interactive permissions) is needed.

## Alternatives
- **Migrate to ACP now**: reduces long-term dependencies, but it is a base change that would delay v1 without improving the productivity of the builder immediately.

## Consequences
- (+) v1 can ship without a transport rewrite.
- (+) The `SessionPort` interface makes future migration a replacement and not a surgery.
- (−) The debt of the adapters is carried away, which is recorded as R-07 risk in the ATAM.

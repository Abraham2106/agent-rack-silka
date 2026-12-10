# ADR-0029: Close a delegation bridge when its stdin ends

> Formerly ADR-19 (ADR-19-stdio-eof.md).

The stdio MCP server does not close its transport on EOF; without closing our
SSE link the process stays alive until the client kills it. Close the server
and its dedicated Hub link on stdin EOF, keep Rack and its sessions alive, and
dispose any connection that opens after shutdown. No change to client
deadlines, wire schemas, or receipt semantics. (Measured at the time: bridge
closes went from forced ~2 s kills to natural exits in tens of ms.)

Pointer: `test/hub-link.test.mjs`, `scripts/e2e-delegation.mjs`.

# ADR-19: Close a delegation bridge when its stdin ends

The stdio MCP server does not close its transport on EOF. Without closing
our SSE link, the process remains alive and the MCP client eventually
kills it. Close the server and its dedicated Hub link; keep Rack and its
sessions alive. A connection that opens after shutdown must dispose of
itself. No change to client deadlines, wire schemas, or receipt semantics.

## Verification

Run the hub-link tests and the real-loopback synthetic delegation E2E.
The load probe records natural exit; require code 0 on reconnect, then
verify the same session and all existing assertions. In the Windows ABBA
experiment (mock GitHub and synthetic agents), complete runs were 39.743
and 39.675 s before, 29.580 and 28.500 s after. Each of 12 old bridge closes
took about 2 s and was forced; all 12 candidate closes exited naturally
in 22–38 ms. This is not model or remote webhook latency.

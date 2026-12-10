# ADR-0004: Run Code Mode in an isolated Node process with the permission model

- Status: Accepted
- Date: 2026-11-21
- Related: ADR-0003, ADR-0009, `docs/architecture/security.md` (TH-15)

## Decision

Each execution runs in a short-lived Node child process with `--permission`
and no filesystem or child-process grants. Node's permission model does not
restrict the network, so a resolution hook denies network/process modules and
removes `fetch`/`WebSocket`/`EventSource`/`process.binding` before user code
loads. The only output channel is IPC to the bridge, which re-validates every
call (in-depth defense). Oversize output is stored and returned by reference,
never truncated (ADR-0002).

Rejected for now: Node `vm` (not a security mechanism), `isolated-vm` (native
build), Deno (second runtime), containers (heavy), Workers/workerd (extra
runtime). Revisit if a leak appears, or when Node restricts network in the
permission model — replace `SandboxRunner` behind the same interface.

Pointer: `src/silka/codemode/sandbox-hook.mjs`, `limits.mjs`;
negative tests T-SEC-01…07 in `test/codemode.test.mjs`.

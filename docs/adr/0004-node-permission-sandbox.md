# ADR-0004: Run Code Mode in an isolated Node process with the permission model

- Status: Accepted
- Date: 2026-11-21
- Related decisions: ADR-0003, ADR-0009; [security.md](../architecture/security.md)

## Context
`silka_execute` runs code written by a model. That code may be wrong, or malicious if the manager received a prompt injection. You should be able to call the `silka` API and nothing else: no disk, no processes, no network, no unlimited consumption.

## Decision
- Each execution runs on a **short-lived Node child process** with `--permission`, without file system or child process permissions. Verified in Node 22.22 of the reference machine: read, write and launch processes return `ERR_ACCESS_DENIED`.
- Node 22’s permission model does not restrict network access:
  - a module resolution hook rejects `net`, `http`, `https`, `http2`, `tls`, `dgram`, `dns`, `child_process`, `worker_threads`, `cluster`, `vm`, `inspector`, and `module`;
  - remove `fetch`, `WebSocket`, `EventSource`, and `process.binding` before loading the code.
- The only output is an IPC channel with the bridge, which exposes the `silka` API with case validation and applies the bridge policy (in-depth defense).
- Limits:
  - wall time per execution;
  - heap (`--max-old-space-size`);
  - number of IPC calls per execution;
  - The answer size. What exceeds the answer is saved and returned by reference, without truncating it (ADR-0002).

## Alternatives considered
| Option | Why not (for now) |
|---|---|
| Node `vm` module | Node's documentation explicitly says it's not a security mechanism. |
| `isolated-vm` | Strong V8 insulation, but is a native unit with Windows (ADR-0009) compilation |
| Deno with `--deny-*` | Mature Sandbox, but add another runtime to the install |
| Container (Docker) | Strong insulation, but heavy and not always available in Windows |
| Cloudflare Workers / workerd | Designed for this, but it's an additional runtime. |

## Consequences
- (+) No new dependencies; works on Windows, macOS, and Linux.
- (−) The network is blocked by a denial list, not by the runtime. **negative tests are required by ** for each track (T-SEC-01... 07) and reviewed when you upload Node version.
- (−) Permission model is recent. If a leak appears, the prepared alternative is `isolated-vm` or Deno behind the same interface (`SandboxRunner`).
- Check when Node includes network restrictions in the model permission. At that time the refusal list is replaced.

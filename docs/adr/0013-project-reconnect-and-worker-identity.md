# ADR-0013: Reconnect by project ID and preserve worker identity

> Formerly ADR-03 (ADR-03-project-reconnect-and-worker-identity.md).

**Status:** Proposed.

## Decision

Reconnect takes a known `projectSessionId` via the client's existing
connector/status route — no search by name, second registry, or transport. A
project ID is a locator, not permission: roots are checked on every entry
point, and missing vs. inaccessible IDs stay indistinguishable.

Add OpenCode as a project worker only where the host can enforce the requested
access; journal the project/task → native conversation mapping after a
confirmed launch. Do not import unrelated conversations or fall back to an
unrestricted worker.

Rejected: searching by name on every connection, and making a native worker
conversation the project identity (couples discovery/Git/follow-up to one
provider).

Residue from companion spec (`archive/historical/specs/adr-03-project-reconnect.md`):
Phase 2 stays fail-closed — a prompt or worktree alone does not enforce
containment, so OpenCode worker continuity is not enabled until a host-tested
adapter can; missing/expired native conversations return unavailable, never a
fresh launch.

Pointer: `test/project-reconnect.test.mjs`.

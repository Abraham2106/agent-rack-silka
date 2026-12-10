# Spec: Project reconnect and worker continuity

**Status:** Phase 1 implemented; phases 0 and 2 require separate evidence. Implements [ADR-03](../adr/ADR-03-project-reconnect-and-worker-identity.md).

## Phase 0 — existing route

Use a Git fixture with one tracked file. Open a named project via the actual OpenCode MCP client and record the returned project ID, origin and base commit. Connect from a separate client configuration registered for the same root. Delegate a one-file change to Codex with an acceptance criterion and a stable idempotency key. Retry the identical request once and verify the same Silka session ID, one project task, a real Git diff in the assigned worktree and the original checkout's unchanged HEAD and status. OpenCode queries the result. A synthetic hub test is useful but does not replace the real-client proof.

## Phase 1 — direct reconnect

```sh
silka project reconnect <projectSessionId> --config <config-local.json>
```

Use the same profile you register for the local `delegation-mcp` process. The command writes one JSON status to stdout, or a diagnostic to stderr with a nonzero exit code. It does not launch a worker or modify the checkout.

- Input: an explicit project ID plus the reconnecting client's existing local connector profile. A host-side entry point invokes `silka_project_status({projectSessionId})` and returns the existing project identity, pinned commit and task state. No new MCP method is required.
- Resolve authorization through the current connector. A client scoped to a different root cannot confirm the existence of a project, obtain task metadata or request a follow-up. Check root authorization before returning any project data; missing and inaccessible IDs must not be distinguishable to an unauthorized caller.
- Invalid ID fails validation. Stale or inaccessible ID fails closed; no automatic search by name, worktree creation, relaunch, branch switch, or policy widening. Ordinary hub authentication and ownership checks still apply.
- Disconnection does not change the pinned commit. If hub status is unavailable, report that explicitly; do not fabricate a live or completed task.

## Phase 2 — OpenCode worker continuity

**Not enabled.** Existing project delegation accepts supported Codex sandbox configurations; OpenCode may open/query a project as a client. Passing it a "read-only" prompt or creating a Git worktree does not enforce containment. This phase needs a host-tested adapter that can enforce access on launch and resume before we add native ID persistence.

- Eligibility: read-only initially; require enforceable host containment for the selected worker and fail closed when unavailable. Keep the task tied to its project worktree, prevent fallback to the main checkout, and leave existing Codex behavior unchanged. Do not launch against a private or production repo for initial verification.
- Map `{projectSessionId, silkaSessionId}` to adapter kind, native conversation ID and immutable worktree identity. Persist after confirmed launch; native ID is internal routing data, not an authorization credential. No transcript import is required.
- An identical launch retry within the project returns the existing Silka ID without starting a second worker. Reusing the key for a different request is a conflict. A lost launch acknowledgment stays unresolved until the adapter can verify the existing worker; never start another worker blindly.
- An authorized follow-up routes to the same native ID and same worktree after the prior turn. Missing/expired native conversation or invalid worktree returns unavailable rather than silently starting fresh. Simultaneous identical launch attempts must admit only one worker. Externally launched sessions are not adopted automatically.
- Test with a second client: project lookup, same-task retry, follow-up against the same native ID, authorization denial for a different root, expired-native and disconnected-hub paths. Check Git evidence separately from the worker's summary. Phase 2 is intentionally outside the direct reconnect implementation.

# ADR-03: Reconnect by project ID and preserve worker identity

**Status:** Proposed.

## Context

A Silka project session has a pinned Git commit and an identity independent of the client that opened it. An authorized client can already query it with `silka_project_status({projectSessionId})`. Discovery by name is useful when the ID is not known, but it can be ambiguous. The supported project worker is currently Codex. An OpenCode conversation launched outside Silka is not evidence of a Silka delegation and must not appear as one.

## Decision

1. Establish a baseline on the existing route: OpenCode opens a disposable project, a separate local client finds it, delegates one change to Codex, and both clients observe the same task. Verify the worktree and unchanged original checkout independently in Git.
2. Add a local reconnect entry point that takes a known `projectSessionId` and reuses that client's existing connector configuration. Call the existing status tool; do not create new sessions, search by name automatically, or introduce a second registry or transport. A project ID is a locator, not permission.
3. In a separate delivery, add OpenCode as an explicitly supported project worker, starting with read-only tasks. Only enable it where the host can enforce the requested access, not merely where the runner can be asked to behave. Journal the mapping from project and Silka task to native worker conversation after a confirmed launch; route follow-ups to that conversation. Do not import unrelated conversations or fall back to an unrestricted worker.

Clients continue speaking over local stdio to their configured connector, with the hub kept local and authenticated. The connector checks the project's Git root against that client's authorized roots and hub policy on every entry point. Cross-client visibility inside a shared project is intentional; a project or worker ID does not confer access outside that scope.

## Delivery and integration

Keep the three decisions in independently reviewable documents, not three simultaneous core changes. Prove the existing Codex handoff first, ship direct reconnect on the existing contract second, and only then validate the OpenCode worker adapter. One integrator owns changes to shared identity and evidence semantics so parallel worktrees do not produce divergent definitions of a session or completion.

## Alternatives and consequences

- Keep searching by name on every connection: no new entry point, but repeated setup and duplicate names complicate automation.
- Make a native worker conversation the project identity: simpler for one runner, but couples project discovery, Git state and follow-up to one provider.
- Reuse Silka's IDs and add adapter-private identity mapping: keeps the existing contract and supports multiple runtimes, at the cost of explicitly handling missing, expired and ambiguous worker state.

The reconnect change aims to reduce navigation and setup, not model runtime. The worker adapter is not a precondition for shipping direct reconnect. See the [spec](../specs/adr-03-project-reconnect.md) and [ablation protocol](../experiments/adr-03-reconnect-ablation.md).

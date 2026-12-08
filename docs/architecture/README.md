# Silka architecture

Start here for the design documentation. The table records the v1 checkpoints and is updated in the same commit as a change to the corresponding milestone.

Lifecycle: Proposal → Spec approved → In development → Verified (QA) → Delivered.

## Documents

| Document | Contents |
|---|---|
| [overview.md](overview.md) | C4 context, containers and components, main workflows, and quality priorities |
| [../adr/](../adr/) | Architecture decision records |
| [../specs/silka-v1.md](../specs/silka-v1.md) | V1 product direction and design principles for token efficiency |
| [../specs/features/](../specs/features/) | F1–F5 specifications and numbered requirements |
| [security.md](security.md) | STRIDE threat model, trust boundaries, and controls |
| [atam.md](atam.md) | Architecture Tradeoff Analysis Method: utility tree, design approaches, sensitivity and tradeoff points, and risks |
| [concurrency.md](concurrency.md) | Shared resources, existing and potential race conditions, invariants, and tests |
| [traceability.md](traceability.md) | Goals, requirements, decisions and components, tests, and status |

## V1 checkpoints

| ID | Feature | Spec | Status | Commit |
|---|---|---|---|---|
| F1 | Batch delegation via Code Mode (`silka_search` / `silka_execute`) | [F1](../specs/features/F1-code-mode.md) | Delivered at this checkpoint; real token measurement pending | See Git history for `feat(F1)` |
| F2 | Worktree isolation, verification, and review cards | [F2](../specs/features/F2-isolated-tasks.md) | Delivered | See Git history for `feat(F2)` |
| F3 | Review inbox | [F3](../specs/features/F3-review-inbox.md) | Delivered at this checkpoint without a TUI view | See Git history for `feat(F3)` |
| F4 | Merge queue with re-verification | [F4](../specs/features/F4-merge-queue.md) | Delivered at this checkpoint without a TUI view | See Git history for `feat(F4)` |
| F5 | Context references and metrics | [F5](../specs/features/F5-context-and-metrics.md) | Delivered at this checkpoint; real baseline pending | See Git history for `feat(F5)` |
| H1 | Fixes for existing races (C-01–C-07) | [concurrency.md](concurrency.md) | Delivered | See Git history for `feat(H1)` |

## Features delivered before v1

Hub and TUI, message queuing and immediate send, manager notes, the MCP bridge (`silka bridge`), shared `.silka/` state, optional Graphify, model catalog, Antigravity-style TUI, and pixel-art logo. See the `silka-roadmap` branch history and `docs/reports/`.

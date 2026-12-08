# Architecture overview

## 1. Context (C4 level 1)

```mermaid
flowchart LR
  U[Builder] -->|TUI / CLI| S((Silka))
  M[Manager: Claude Code or another harness] -->|MCP: silka bridge| S
  S -->|launch and follow up| A1[Codex CLI]
  S --> A2[Cursor CLI]
  S --> A3[OpenCode CLI]
  S -->|Git worktrees and verification| R[(Builder repository)]
  A1 & A2 & A3 -->|model APIs| P[LLM providers]
```

The **builder** is the human, the **manager** is a harness that delegates, and the **agents** are worker CLIs. Silka does not call models directly. It orchestrates agent processes and operates on the repository.

## 2. Containers (C4 level 2)

| Container | Process | Responsibility | State it owns |
|---|---|---|---|
| **Hub** (`silka hub`) | Node, one per machine and port | Sessions via Agent Rack, message dispatch, and merge queue (F4) | Agent Rack's in-memory sessions |
| **Bridge** (`silka bridge`) | Node, one per MCP client | MCP proxy to the hub, Code Mode (F1), permissions, and depth limit | None persisted |
| **Code Mode sandbox** | Ephemeral Node process with `--permission` | Run the manager's program against the `silka` API over IPC | None |
| **Shim** (`shims/agent-shim.mjs`) | Node, one per agent turn | Adapt each CLI, capture events and state, track history and interrupts | Writes `.silka/` and history files |
| **TUI** (`silka ui`) | Node and Ink | Human view and controls | Read-only view of stored state |
| **File store** | Disk | `~/.config/silka/*` (global) and `<workspace>/.silka/*` (per repository) | Queue, notes, origins, histories, tasks, decisions, metrics |

## 3. V1 components (C4 level 3, inside the hub and bridge)

```mermaid
flowchart TB
  subgraph Bridge
    CM[Code Mode: search and execute] --> API[Typed Silka API]
    API --> PERM[Policy: workspaces, delegation depth, allowlist]
  end
  subgraph Hub
    SES[Agent Rack sessions]
    DSP[Message dispatcher]
    TSK[F2 task manager: worktree, verification, and review card]
    RVW[F3 review inbox]
    MQ[F4 merge queue: single writer]
    CTX[F5 context bundle]
    MET[F5 metrics]
  end
  PERM -->|IPC| SES & TSK & RVW & MQ & CTX & MET
  TSK --> SES
  RVW --> MQ
  MQ -->|returns failures| SES
```

## 4. Main workflows

**Batch delegation (F1 + F2):**
1. The manager calls `silka_execute(code)`.
2. The bridge starts the sandbox, and the program calls `silka.launch(plan)`.
3. Each task gets a worktree and a session. `waitAll` waits on the hub without blocking the sandbox.
4. When each task finishes, Silka runs `verify` and creates a review card.
5. The program filters the cards and returns only the relevant ones.

**Review and merge (F3 + F4):**
1. The builder opens the inbox and approves or rejects the result.
2. Approved tasks enter the single-writer merge queue.
3. The queue rebases, verifies again, and merges. If a step fails, it returns the task to its session with the error.

## 5. Quality priorities

See [atam.md](atam.md) for details.

1. **Token efficiency by design** without a loss of quality.
2. **Security:** sandboxing, clear trust boundaries, and execution within permitted scope.
3. **Correctness under concurrency:** no duplicate or missing deliveries, and no corrupted merges.
4. **Builder productivity:** time to delegate and review.
5. **Maintainability:** a small core and few dependencies.
6. **Portability:** first-class Windows support, plus macOS and Linux.

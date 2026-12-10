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

Builder = human; manager = delegating harness; agents = worker CLIs. Silka
orchestrates agent processes; it does not call models directly.

## 2. Containers (C4 level 2)

File pointers only; behavior lives in the named modules/specs.

| Container | Implementation |
|---|---|
| Hub (`silka hub`) | `src/silka/hub.mjs` — sessions via Agent Rack, dispatch, merge queue |
| Bridge (`silka bridge`) | `src/silka/bridge.mjs` — MCP proxy, Code Mode, policy/depth |
| Code Mode sandbox | `src/silka/codemode/` — ephemeral Node `--permission` process, IPC only |
| Shim | `shims/agent-shim.mjs` — per agent turn; writes `.silka/` |
| TUI (`silka ui`) | `src/silka/ui.mjs` — read-only human view/controls |
| File store | `~/.config/silka/*`, `<workspace>/.silka/*` — ADR-0007 |

## 3. Components (C4 level 3, inside hub and bridge)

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

Workflows: batch delegate (`silka_execute` → launch → hub `waitAll` → verify →
cards); review/merge (approve → queue rebases, re-verifies, merges). Quality
priorities: token efficiency, security, concurrency correctness, productivity,
small core, Windows-first portability. See [atam.md](atam.md).

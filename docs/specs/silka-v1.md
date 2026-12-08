# Silka v1: delegate in batch, receive it done well, with fewer tokens by design

State: proposal for approval.

## 1. Thesis

When you delegate many tasks in parallel, writing code is no longer the bottle neck. The bottleneck is you, at two moments:

1. **Delegate:** write N tasks, choose agent and model, launch them.
2. **Review:** read N transcripts or diffs, decide whether everything went well, merge without conflict.

The tools that already exist (Driver, Emdash, Superset, subagents of Claude Code, background agents of Cursor) solve *launching in parallel*. Silka v1 solves *batch launching and batch verification with confidence*, spending fewer tokens **because of how the system is designed, not by cutting information**.

## 2. Guiding principle: savings by architecture, never by cutting

Rule: **the model receives results, not process.** All that can be done determinically is done by the system, and the model only sees what it needs to decide. Nothing useful is lost: what does not enter the context is saved and is requested by reference.

| # | Principio | What it means in Silka | What is NOT done |
|---|---|---|---|
| P1 | **Data stays where it is produced** | Transcripts, logs, diffs and test outputs live in the hub and in `.silka/`. Only the already code-filtered result enters the context. | Paste logs in the "just in case" context. |
| P2 | **By reference, not by copy ** | Everything has an id (`task:3f2a`, `diff:3f2a` and `log:3f2a#tests`). The model requests the detail only if you need it. | Summarize something in an irreversible way. You can always recover the original. |
| P3 | **Minimum, minimal interfaces** | 2 tools (Code Mode) instead of ~20, with a typed API discovered on demand. | Loading all tool definitions on every turn. |
| P4 | **Deterministic code does the work** | Wait, run, run tests, `git diff`, launch, merge, re-verify: all of that is code, not model turns. | Using a model turn to "check whether it's done." |
| P5 | **One shot per intent** | "Launch these 5, wait and bring me the cards" is a single call. | 20 chained calls that go through the context. |
| P6 | **Exact, not bulky** | A pointer map of the repo; the agent returns the exact symbol or function. | Reading entire files or the whole repo. |
| P7 | **Never compress the payload** | Code, requirements, errors and diffs are passed in full when requested. Only the noise is filtered: progress bars, repeated logs, passing tests. | Making up an error or a requirement in order to save. |
| P8 | **Tokens and quality are measured together** | Each optimization is validated against the approval rate of the verifications (repeating real PRs). Revert optimizations that reduce quality. | Celebrate a savings without measuring quality. |

## 3. The 4 pieces of v1

### 3.1 Batch delegation via Code Mode (synergy with Cloudflare / Anthropic)

**Idea.** Like Cloudflare's Code Mode and Anthropic's *code execution with MCP*, Silka stops exposing ~20 MCP tools and exposes **2**:

- `silka_search(query)`: returns only the relevant TypeScript signatures from the Silka API (progressive discovery).
- `silka_execute(code)`: runs a short program against the `silka` API in a sandbox and returns **only** what the program returns.

Current tools (`agent_run`, `agent_session_*` and `silka_*`) are still available for users who do not use Code Mode. Code Mode is a layer above, not a replacement.

**Why does not lower the quality. ** The models write more precise calls in TypeScript (they have seen it much more than examples of * tool calls *). In addition, the filtering makes it an explicit code, which the model wrote and can read, not an opaque heuristic. The intermediate is not lost: it is accessible by id.

**Example: what today takes about 20 calls, in one.**

```ts
const plan = await silka.plan.fromFile('docs/tasks/sprint-12.md'); // tasks and dependencies
const tasks = await silka.launch(plan, { isolate: 'worktree' });   // N sessions in parallel
const done = await silka.waitAll(tasks, { timeoutMin: 45 });       // wait in code, not in model turns
const cards = done.map((t) => silka.card(t.id));                   // card of ~200 tokens each
return cards.filter((c) => c.gates !== 'pass' || c.risk === 'alto'); // only items that need attention
```

**V1 API (minimum, typed surface):**

| Module | Functions |
|---|---|
| `silka.plan` | `fromFile(path)`, `fromList(items)`: tasks with `{ title, scope, deliver, verify, agent?, model?, dependsOn? }` |
| `silka` | `launch(planOrTask, opts)`, `wait(id)`, `waitAll(ids, opts)`, `status(id)` |
| `silka` | `card(id)`: delivery card. `get(ref)` - detail by reference (`diff:`, `log:` and `transcript:` with range) |
| `silka` | `send(id, text, { now })`: queue or "send now". `cancel(id)` |
| `silka.review` | `inbox()`, `approve(id)`, `reject(id, note)`, `discard(id)` |
| `silka.merge` | `queue()`, `status(id)` |
| `silka.state` | `summary()`, `changes(since)`, `decide(text)` |
| `silka.agents` | `list()`, `models(agent)`, `stats(agent, model)` (from the marker) |

**Sandbox implementation (no new dependencies; verified on this machine's Node 22.22):**

1. `silka_execute` launches a child `node --permission` process **without** `--allow-fs-*` or `--allow-child-process`. Verified: reading, writing and launching processes all yield `ERR_ACCESS_DENIED`.
2. Node 22's permission model **does not block the network**. That is why a module-loading bypass (`module.register`) rejects `node:net`, `http`, `https`, `tls`, `dgram`, `child_process`, `worker_threads`, `vm` and `inspector`, and `fetch`, `WebSocket` and `EventSource` are removed from `globalThis` before code runs.
3. The model code only sees a `silka` object whose functions travel through IPC to the bridge. The bridge applies the same permissions as today: `allowedWorkspaces`, it keeps depth and the tool allowlist.
4. Limits: time per execution (default 60 s; `waitAll` use its own cap and do not block the sandbox, because the bridge waits and responds), `--max-old-space-size=128` and maximum output of 8 KB. If the output exceeds 8 KB, **it is not truncated**: a reference is saved and `out:<id>` is returned (P2).
5. The signatures for `silka_search` come from a `silka.d.ts` generated from the real API. It searches by words and returns only the matching fragments.

**What it does not cover.** The internal tools of Codex, Cursor and OpenCode (their Read, Edit and Bash) do not pass through Silka. Code Mode applies to what the manager does with Silka as well as to what subagents - ask Silka for the bridge.

### 3.2 Review inbox

- Each completed task comes as a **card**: what changed, files, decisions, open questions, verify result, diff summary and risk (high, medium or low, depending on diff size, sensitive files and verifications).
- In the TUI, press `r` to open the review inbox, ordered by risk. You can approve (queue a merge), reject with a note (resume the same session), or discard.
- `enter` opens the detail by reference: diff, test output or transcript, loaded only if you ask (P2).
- Run the project commands listed in `verify` in the task worktree before sending the task card to the review inbox (P4).

### 3.3 Merge queue with re-verification

- Each task works on its own `git worktree` and its own branch (`silka/<id>`).
- When approved, the queue merges **one at a time**: it rebases onto main, reruns verify and performs the merge.
- If something fails (conflict or tests), the task returns **to your agent** with the exact error (P7) and is "in repair." The rest continues to progress.
- The leases of `.silka/` (the already existing shared state) warn before launching two tasks that touch the same files.

### 3.4 Context by reference plus measurement

- **Repo snapshot**, once built and reused by all sessions:
  - repo structure;
  - conventions (from `AGENTS.md` / `CLAUDE.md`);
  - verify commands;
  - State block.
  It goes **at the start, always in the same command**, to reuse each provider's prompt cache.
- Each task receives the package and pointers (relevant files and symbols per its `scope`), not file copies (P6).
- **Task measurement:** tokens (from each CLI's usage events: Codex `turn.completed`, OpenCode `step_finish`, Cursor result), cost, time, number of turns, verify results and whether it was approved on the first try. `.silka/metrics.jsonl`.
- `silka.agents.stats()` and the TUI `m` view show the table by agent and model. It is the basis for the future marker. In v1 only data are collected; there is no automatic routing.

## 4. Out of scope for v1 (against the snowball effect)

Memory systems (Mem0, Letta...), model routers, cell notifications, recipe catalogue, local models, ACP as transport, and integrate Serena, cxpak or RTK. Each one enters **only** if v1 shows the filter works and passes: active maintenance, MIT or Apache license, separate and optional process, fixed version, contract test and measured benefit.

## 5. Acceptance criteria (measured in this repo)

1. **Launch:** 5 tasks from a plan file, launched in less than 2 minutes with **one** Claude call (`silka_execute`).
2. **Review:** each card is decided in less than 1 minute without opening the transcript.
3. **Quality:** fewer than 1 in 5 approved deliveries break something when merging (the queue detects it and returns it).
4. **Tokens by design:** for the same batch, Claude spends **at least 70% fewer** input tokens with Code Mode than with current tools.
5. **Quality intact:** the verify pass rate **does not drop** against the baseline (P8).
6. **Sandbox: ** the `silka_execute` code cannot read or write disk, launch processes or open network. There is automatic evidence for each case.

## 6. Risks

| Risk | Mitigation |
|---|---|
| The sandbox has a leak (network or unlocked module) | Denylist plus tests that try each path. The bridge continues to apply permissions on its side (in-depth defense). |
| The model writes code that fails | The error becomes complete and legible (P7) for correction. `silka_search` typed signatures reduce errors. |
| worktrees duplicate `node_modules` or databases and ports | Installation by worktree only if the plan so requests; port per task configurable. It is a known limit of the pattern and is documented. |
| Sequential merging gets slow | The queue is sequential for security. What does not share files (according to the leases) can be verified in parallel. |
| The tokens measurement depends on what each CLI reports | The source of each number is recorded. If a CLI does not report, it is marked 'sin dato'; it is never invented. |

## 7. Construction order

1. **Code Mode:** typed `silka` API, `silka.d.ts`, sandbox, `silka_search` and `silka_execute` with sandbox evidence.
2. **Worktrees and per-task verification:** launch isolated, run `verify` and build the card.
3. **Review inbox in TUI and API.**
4. **Merge queue with re-verification and return to the agent.**
5. **Context and metrics package:** measure criteria 4 and 5 against the baseline.

Each phase is delegated, reviewed and lands with a commit, as in previous phases. In the end there is a round of E2E and QA against section 5.

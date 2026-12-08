# Silka v1: delegate a lot at once, receive it well done, with less tokens per design

State: proposal for approval.

## 1. Tesis

When you delegate many tasks in parallel, writing code is no longer the bottle neck. The bottle neck is you in two moments:

1. **Encargar:** write N orders, choose agent and model, launch them.
2. **Revise: ** read N transcripts or diffs, decide if every thing went well, mix without conflict.

The tools that already exist (Driver, Emdash, Superset, subagents of Claude Code, background agents de Cursor) resuelven *lanzar en paralelo*. Silka v1 solves * order in lot and check in lot with confidence *, and does so by spending less tokens **by how the system is designed, not because it cuts information**.

## 2. Principio rector: ahorro por arquitectura, nunca por recorte

Rule: **el model receives results, not process.** All that can be done determinically is done by the system, and the model only sees what it needs to decide. Nothing useful is lost: what does not enter the context is saved and is requested by reference.

| # | Principio | What it means in Silka | What is NOT done |
|---|---|---|---|
| P1 | **The data are left where ** is produced | Transcripts, logs, diffs and test outputs live in the hub and in `.silka/`. To the context the result already filtered by code increases. | Paste logs in the "just in case" context. |
| P2 | **By reference, not by copy ** | Everything has an id (`task:3f2a`, `diff:3f2a` and `log:3f2a#tests`). The model requests the detail only if you need it. | Summarize something in an irreversible way. You can always recover the original. |
| P3 | **Minimum interfaces and set ** | 2 tools (Code Mode) instead of ~ 20, with a typed API that is discovered on demand. | Load all tool definitions in each shift. |
| P4 | **The determinist does the code** | Wait, run, run tests, `git diff`, order, mix, re-verify: all that is code, not model shifts. | Use a model turn to "check if it's over." |
| P5 | **Una go and go by intention ** | "Throw these 5, wait and bring me the chips" is a single call. | 20 chained calls that go through the context. |
| P6 | **exact, non-voluminos** | Map of the most pointed repo; the agent brings the exact symbol or function. | Read entire files or the full repo. |
| P7 | **Never compress the ** | Code, requirements, errors and diffs are passed in full when requested. Only the noise is filtered: progress bars, repeated logs, passing tests. | To make a mistake or a requirement to save. |
| P8 | **Tokens y calidad se miden juntos** | Each optimization is validated against the approval rate of the verifications (repeating real PRs). Revert optimizations that reduce quality. | Celebrate a savings without measuring quality. |

## 3. Las 4 piezas de v1

### 3.1 Batch delegation via Code Mode (synergy with Cloudflare / Anthropic)

**Idea.** Like the Code Mode de Cloudflare and the * code execution with MCP* de Anthropic, Silka stop exposing ~ 20 tools MCP y expone **2**:

- `silka_search(query)`: returns only the relevant TypeScript signatures from the Silka API (progressive discovery).
- `silka_execute(code)`: runs a short program against the API `silka` on a sandbox and returns **solo** what the program returns.

Current tools (`agent_run`, `agent_session_*` and `silka_*`) are still available for customers who do not use Code Mode. Code Mode is a layer above, not a replacement.

**Why does not lower the quality. ** The models write more precise calls in TypeScript (they have seen it much more than examples of * tool calls *). In addition, the filtering makes it an explicit code, which the model wrote and can read, not an opaque heuristic. The intermediate is not lost: it is accessible by id.

**Example: what today are about 20 calls, on a sole.**

```ts
const plan = await silka.plan.fromFile('docs/tasks/sprint-12.md'); // tasks and dependencies
const tasks = await silka.launch(plan, { isolate: 'worktree' });   // N sesiones en paralelo
const done = await silka.waitAll(tasks, { timeoutMin: 45 });       // wait in code, not in model turns
const cards = done.map((t) => silka.card(t.id));                   // ficha de ~200 tokens c/u
return cards.filter((c) => c.gates !== 'pass' || c.risk === 'alto'); // only items that need attention
```

**V1 API (minimum surface, tipada):**

| Module | Funciones |
|---|---|
| `silka.plan` | `fromFile(path)`, `fromList(items)`: tasks with `{ title, scope, deliver, verify, agent?, model?, dependsOn? }` |
| `silka` | `launch(planOrTask, opts)`, `wait(id)`, `waitAll(ids, opts)`, `status(id)` |
| `silka` | `card(id)`: delivery sheet. `get(ref)` - detail by reference (`diff:`, `log:` and `transcript:` with range) |
| `silka` | `send(id, text, { now })`: cola o "enviar ya". `cancel(id)` |
| `silka.review` | `inbox()`, `approve(id)`, `reject(id, note)`, `discard(id)` |
| `silka.merge` | `queue()`, `status(id)` |
| `silka.state` | `summary()`, `changes(since)`, `decide(text)` |
| `silka.agents` | `list()`, `models(agent)`, `stats(agent, model)` (del marcador) |

**Implementation of the sandbox (without new dependencies; verified in Node 22.22 of this machine): **

1. `silka_execute` lanza un proceso hijo `node --permission` **sin** `--allow-fs-*` ni `--allow-child-process`. Verificado: leer, escribir y lanzar procesos dan `ERR_ACCESS_DENIED`.
2. El permission model de Node 22 **does not block the network**. That's why a load hole of modules (`module.register`) rechaza `node:net`, `http`, `https`, `tls`, `dgram`, `child_process`, `worker_threads`, `vm` e `inspector`, y se eliminan `fetch`, `WebSocket` y `EventSource` de `globalThis` before you run the code.
3. The model code only sees a `silka` object whose functions travel through IPC to the bridge. The bridge applies the same permissions as today: `allowedWorkspaces`, it keeps depth and white list of tools.
4. Limits: time per execution (default 60 s; `waitAll` use its own cap and do not block the sandbox, because the bridge waits and responds), `--max-old-space-size=128` and maximum output of 8 KB. If the output exceeds 8 KB, **no se trunca**: a reference is saved and returned `out:<id>` (P2).
5. The signatures for `silka_search` come from a `silka.d.ts` generated from the actual API. It is sought for words and only the matching fragments are returned.

**What does not cover. ** The internal tools of Codex, Cursor and OpenCode (their Read, Edit and Bash) do not pass through Silka. Code Mode applies to what the manager does with Silka as well as to what subagents - ask Silka for the bridge.

### 3.2 Review inbox

- Each completed task comes as **ficha**: what changed, files, decisions, open questions, result of the verifications, diff summary and risk (high, medium or low, depending on diff size, sensitive files and verifications).
- In the TUI, press `r` to open the review inbox, ordered by risk. You can approve (queue a merge), reject with a note (resume the same session), or discard.
- `enter` opens the detail by reference: diff, test output or transcript, loaded only if you ask (P2).
- Run the project commands listed in `verify` in the task worktree before sending the task card to the review inbox (P4).

### 3.3 Merge queue with re-verification

- Each task works on its own `git worktree` and its own branch (`silka/<id>`).
- When approved, the tail blends **from one in a **: it overruns the main branch, reruns the verifications and makes the mixture.
- If something fails (conflict or tests), the task returns **a your agente** with the exact error (P7) and is "in repair." The rest continues to progress.
- The leases of `.silka/` (the already existing shared state) warn before launching two tasks that touch the same files.

### 3.4 Context by reference plus measurement

- **ZRepo**, once built and reused by all sessions:
  - estructura del repo;
  - convenciones (de `AGENTS.md` / `CLAUDE.md`);
  - verification commands;
  - State block.
  It goes **al start and always in the same command **, to take advantage of the prompt cache of each supplier.
- Each order receives the package and tips (relevant files and symbols according to the `scope`), not file copies (P6).
- **Task measurement:** tokens (of the use events of each CLI: `turn.completed` de Codex, `step_finish` de OpenCode, resultado de Cursor), cost, time, number of turns, result of verifications and if it was approved to the first. `.silka/metrics.jsonl`.
- `silka.agents.stats()` y la vista `m` del TUI show the table by agent and model. It is the basis of the future marker. In v1 only data are collected; there is no automatic routing.

## 4. Out of v1 (by the way, against the snowball effect)

Memory systems (Mem0, Letta...), model routers, cell notifications, recipe catalogue, local models, ACP as transport, and integrate Serena, cxpak or RTK. Each one enters **solo** if v1 shows that the filter is missing and passed: active maintenance, MIT or Apache license, separate and optional process, fixed version, contract test and measured benefit.

## 5. Acceptance criteria (measured in this repo)

1. **Order: ** 5 tasks from a plan file, released in less than 2 minutes with **una** called Claude (`silka_execute`).
2. **Revise: ** each tab is decided in less than 1 minute without opening the transcript.
3. **Quality: ** less than 1 in 5 approved deliveries breaks something when mixing (the tail detects and returns it).
4. **Tokens by design: ** for the same lot, Claude spends **at least 70% de** tokens input with Code Mode that with current tools.
5. **Quality intact: ** the rate of verifications passing **no down ** against the base line (P8).
6. **Sandbox: ** the `silka_execute` code cannot read or write disk, launch processes or open network. There is automatic evidence for each case.

## 6. Risks

| Riesgo | Mitigation |
|---|---|
| The sandbox has a leak (network or unlocked module) | List of denial more tests that try each track. The bridge continues to apply permissions on its side (in-depth defense). |
| The model writes code that fails | The error becomes complete and legible (P7) for correction. `silka_search` typed signatures reduce errors. |
| worktrees duplicate `node_modules` or databases and ports | Installation by worktree only if the plan so requests; port per task configurable. It is a known limit of the pattern and is documented. |
| Mezclar en cadena se vuelve lento | The tail is sequential for security. What does not share files (according to the leases) can be verified in parallel. |
| The tokens measurement depends on what each CLI reports | The source of each number is recorded. If a CLI does not report, it is marked "without data"; it is not invented. |

## 7. Construction order

1. **Code Mode:** API `silka` tipada, `silka.d.ts`, sandbox, `silka_search` y `silka_execute`with sandbox evidence.
2. **Worktrees and task-by-task verifications:** lanzar aislado, correr `verify` y generar la ficha.
3. **Review inbox in TUI and API.**
4. **Mix tail with re- verification and return to the agent.**
5. **Context and metric package; ** measure criteria 4 and 5 against the base line.

Each phase is delegated, reviewed and carried a commit, as in the previous phases. In the end there is a round of E2E and QA against section 5.

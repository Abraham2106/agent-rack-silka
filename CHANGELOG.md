# Changes

Format: the most recent first. The why of each decision is in `docs/adr/` and requirements in
`openspec/specs/`.

## 0.1.0-beta.1 (unreleased, proposed tag `v0.1.0-beta.1`)

### Ensembles (opt-in)
- `silka verify` runs operator-selected Node tests on a clean copy of the exact commit and records the trusted
  verification that the default mission gate reads (ADR-0012). A file that stops before its end, or a writing turn
  that committed nothing, is never a pass. `--protect <path>` holds a changed helper or configuration file for
  review, and the record keeps the command, exit code, tests run, times and output hash. `--minutes <1-60>` gives slow
  tests more than the two minutes of a check, and running out of them is now called `timeout`.
  A coordinator is told of it, with the test that did not end, and a failed check says how many failures it does not show.
- A mission waits in `waiting-verification` until the operator's check exists. Only a failed check uses a retry or
  ends in `needs-correction`. A missing one used to launch a second worker or end the mission.
- Named ensembles keep one identity, root run and immutable charter per project. Moving the base commit is an
  explicit, audited fast-forward (ADR-0032).
- A dedicated hub can admit every launch itself: one credential per ensemble, turns reserved before dispatch and
  charged to all ancestors, and direct launches denied and audited (ADR-0033). It accepts one generation of
  children, starts nothing after expiry, and refuses a read-only launch the agent cannot enforce.
- `silka stop <session>` cancels one session. `silka stop --all` pauses the ensemble with its children and cancels all
  of them. `silka resume` undoes that pause and retries a blocked coordinator, and `silka budget` shows the state.
  Operator only: no role or run tool of an agent lifts the pause or prevents it.
- Eight ensemble commands share one grammar across the CLI and a single MCP tool (ADR-0033).
- A persistent coordinator wakes from the journal with receipt-backed launches, durable context and rejection of
  stale epochs (ADR-0034). Child ensembles are only requested, never created. A pause, a full hub or an answer
  wrapped in a code block no longer blocks it for good, and only one hub can coordinate a configuration directory.
- A coordinator can ask for workers, and the hub launches them within the limits of the grant. Every delivery and
  every verdict of `silka verify` wakes it, also after a crash of the hub. Opt in per grant (ADR-0035).
- With `workers.check` in the grant, the hub checks a delivery when it arrives. The coordinator no longer spends one turn
  to ask for the check and another to read it, and a task that waits for that part starts as soon as it passes (ADR-0035).
- The hub starts and collects workers in about half the time: it reads what Git keeps in small files instead of starting
  Git (21 processes became 4 for three workers), and it reacts when a turn, a check or a message ends, not a second later.
  The checks of a grant run in a thread of the hub, without a program that loads everything and connects back to it.
- An ensemble can ask for other ensembles, with `coordinator.children` in the grant. A child gets the whole request of the
  operator and a part of the turns and agents of its parent, never more, and its parent receives the commit that passed its
  checks. A parent can tell, pause, resume or close it, and stopping the parent stops the whole tree (ADR-0039).
- One hub holds large teams. `workers.maxActive` had a ceiling of 10 and is now 15 by default without a fixed one: the grant, the
  memory of the machine and `maxTurns` decide. The hub makes room for what its grants allow, unless `maxConcurrentSessions` has a
  number of the operator. With 20 ensembles of 15 simulated agents (`npm run e2e:scale`) it notices an end in 3 ms and decides
  in 14 ms (p95), and nothing is lost or started twice, also when the hub dies halfway.
- Each ensemble advances at its own pace. Copies, looks at deliveries and checks run several at once in threads of their
  own: three workers start in 0.8 s and a delivery is collected in 0.3 s.
- A delivery is no longer recorded without its commit when Windows denies Git a file for an instant: the hub looks again.
- An ensemble that needs a person can say so outside this machine: `notify` in the policy file is a command that receives each
  notice until it succeeds. `silka approve` records that a person accepted a commit, a mission that waits for that leaves
  its place to another, and `silka ensembles stats` shows what each accepted commit took (ADR-0040).
- On Windows all the running agents share one watcher of their processes. Before, each agent started a PowerShell every 2.5 seconds that
  took a second of a processor. The shim also adds 1.4 seconds to a turn and not 2.3, and files with accents in their name are tracked.
- The prompt of a coordinator no longer sounds like a ban on asking for work, and the shim of the agents does not wait 450 ms after an
  agent whose output is already closed.
- An ensemble with `persist` no longer ends the moment that a commit passes its checks. Its coordinator hears the verdict first, and
  a correction that also passes takes the place of that commit. It ends when the coordinator answers `finished: true`; silence only
  counts the second time in a row (`goal-settled` in the journal, ADR-0035).
- Claude Code can be continued when the hub died in its first turn: the hub gives it the id of its conversation (ADR-0036).
- The run journal appends each change to a log instead of rewriting one file: with 10,000 events a change takes 6 ms and
  not 422. A directory that only has `runs.json` keeps that format, and `SILKA_RUN_STORE=file|log` still decides (ADR-0038).
- Workers whose account runs out of usage wait and go on by themselves, in the same conversation and copy. It used to be
  a failed delivery: a coordinator spent seven workers in two minutes on an account that was empty, and gave up.
- `coordinator.persist` keeps an ensemble going until one commit passes every check of the grant. Failures that time can
  solve no longer block it, and it is woken when nothing runs and the goal is not reached. `maxTotal` accepts up to 10000.
- Finished work is no longer lost when its turn ends badly. A commit from a turn that ran out of time could never be
  checked, and the ensemble waited for its verdict without end. A check that gives nothing twice is now always told.
- An OpenCode turn waits one minute, after its final answer, for what its agent left in the background. It stayed open
  until its limit when that was a test server.
- A coordinator can also continue one of its workers, for example to correct a delivery that failed its check. The
  worker keeps its conversation and its copy (ADR-0036).
- A coordinator cannot drop a request in silence. When no worker is open, it has to ask for one, submit a commit, set
  an alarm or say in a note that nothing is left. Any other answer is discarded and the messages come again (ADR-0035).
  While a commit it submitted still waits for its verdict it may answer nothing, because that verdict wakes it. Such an
  answer was discarded too, and three of them stopped the ensemble. The prompt now lists those commits as `checking`.
- A coordinator can submit only what a worker delivered. A made-up commit was accepted, and the ensemble waited without
  end for its verdict (ADR-0035).
- A coordinator is told when a delivery ends the process of its own tests. The check gave `not_run` and nobody heard of it.
- The hub refuses a `workers.check` that `silka verify` could never run, such as `protect: ["test/"]`. It used to start, and
  every check failed with nobody told.
- A grant can name a `checker`: the coordinator may ask that agent, read-only and in its own copy, what is wrong with
  a delivery. Its answer is an opinion and never a verdict (ADR-0035). The coordinator reads all of it: the first real
  checks named the line and the input of every defect, and only "one defect found" arrived.
- A read-only Codex turn cannot ask to leave its sandbox, also when the Codex configuration of the user approves such
  requests by itself (ADR-0035). `SILKA_CODEX_ESCALATION=0` in the `env` of an agent does the same for turns that write.
- What the operator writes to a coordinator is for the coordinator: a worker can no longer find those notes with
  `silka search` or `open`. A worker is told who works beside it, so that two of them do not write the same file (ADR-0035).
- A Codex worker that may commit finds the rest of its environment ready: it can talk to its team from inside its
  sandbox, and on Windows `CHROME_PATH` names a browser that answers there. In a real run, 14 of 25 minutes went to
  correcting code against a browser that never loaded a page. Such a worker no longer asks to leave its sandbox (ADR-0035).
- On Windows, a workspace run that is stopped while it starts leaves no process behind. Stopping one takes about a second more.
- A coordinator is told that a passed verdict covers only the operator's tests, and that nobody has read the code.
- `workers.check` in a grant lists the tests of the operator, and the hub runs them when the coordinator submits a commit.
  It is off by default, because it runs the delivered code with nobody looking first (ADR-0035).
- A command of a Codex worker on Windows takes about 2 seconds instead of 8. Codex checked 4987 files of its desktop app
  before each one (ADR-0035).
- `silka verify` keeps `ProgramFiles`, `ProgramFiles(x86)` and `LOCALAPPDATA` for the tests. Without them it refused correct
  code that looks for an installed browser. A worker is told which variables a check keeps, and that it can
  try as often as it needs (ADR-0035).
- An answer of the coordinator is never rejected for its length. On its first real task the model wrote a good plan of
  26000 characters, the limit was 10000, and a turn of four minutes was lost. A task that does not fit in the prompt of
  its worker stays whole in the journal, and the worker is told how to read it. An answer that cannot be used for
  another reason goes back to the coordinator to be corrected instead of being written again (ADR-0034).
- A turn of the coordinator has 15 minutes instead of 5 when its grant sets no `timeoutMs` (ADR-0034).
- A failed check says which tests failed and what they printed, to the coordinator and on both views. Before, `failed` was
  all it knew, and it had to guess (ADR-0035).
- What a worker left without committing is kept as a commit and reported, so that another worker goes on from it instead
  of writing it again (ADR-0035).
- The coordinator can name its tasks and make one wait for others with `after`. It starts by itself when they passed
  their checks, and is told their commits (ADR-0035).
- A worker waits for an answer with `silka inbox --wait`, and is told that all it needs is in its worktree or comes that way.
  In a real run one looked for the answer in the home folder of the user (ADR-0035).
- Workers can write to the coordinator and to each other with `silka post`, and read what is for them with `silka inbox`.
  A question wakes the coordinator, and a note or a decision does not. Decisions, also those the coordinator returns in
  `decide`, are in the prompt of every worker that starts or continues later (ADR-0035).
- `silka ensembles` shows who is in each ensemble, its tasks, messages and notes. `silka ensembles serve` is a live page on
  127.0.0.1 with the flow, the team board with who writes to whom, where the time goes, the steps and the code of each
  attempt, and a replay. The page is a fixed template that gets only data. It only reads, in English or Spanish (ADR-0037).
- `ctrl+e` in `silka ui` shows the ensembles too: a tree of who works, waits and checks, the three boards, and for each
  worker its last delivery and verdict next to what it says about them, and what it is doing. It only reads (ADR-0037).
- `coordinator.agent` in a grant gives the coordinator another agent than its workers, for example a stronger model
  that divides and reviews what cheaper ones write (ADR-0035).
- `allowCodexCommits` in a grant lets its Codex workers commit, which their sandbox forbids and `silka verify` needs.
  It is off by default, and it opens only what a commit on a `silka/` branch writes in the repository (ADR-0035).
- A coordinator whose account runs out of usage waits and tries again. It used to spend its three attempts in less than
  a minute and stop until a person came (ADR-0034).
- `silka verify` also works after the hub forgot the session, for the exact commit it recorded.
- A worktree that was left half created by a killed hub is completed before a worker uses it. It used to be reused
  with files missing and tracked secrets in place, or to fail on every retry.
- `npm run e2e:ensemble`, `e2e:coordinator`, `e2e:workers` and `e2e:mission` run these paths on a real hub with a
  deterministic worker. `scripts/e2e-coordinator-night.mjs --live <dir> --minutes 2` runs the coordinator with a real
  model, Claude or Codex, and `scripts/e2e-workers-live.mjs --live <dir>` runs it with workers, Claude only.
- `scripts/shadow-report.mjs` compares graded outcomes of denied child requests with work kept local. The
  difference is descriptive only.

First beta. It promises only what has tests and a measured or demonstrated result; the rest is
experimental (default-off flags) or postponed (`FUTURE.md`). Evidence: `docs/reports/`.

### What the beta promises
- Delegate to Codex, OpenCode or Cursor in isolated worktrees; wait for and follow up on a session;
  shared project sessions; review and merge queue; persistent runs with launch receipts.
- Frozen contract (`test/contract/`, `npm run test:contract`): delegate → wait → follow-up → reconnect,
  `silka review`, and run sync. They change only with the maintainer's OK.
- Every newly minted receipt records the hub that minted it: `hub: { version, revision, nodeId? }` (§6.4).

### Experimental, off by default
`SILKA_RUN_MEMORY`, `SILKA_RUN_VARIANTS`, `SILKA_RUN_BUDGETS`, `SILKA_RUN_A2A`, `SILKA_RUN_SELFEDIT`,
`SILKA_RUN_SNAPSHOTS`, `SILKA_RUN_SCHEDULER`, `SILKA_RUN_SYNC`, `SILKA_RUN_AUTOSYNC`. Variants and
budgets/cache (tools only) gained their flags in this release. None has a measured outcome benefit
(`docs/reports/beta-p2-verdicts.md`); self-edit cannot reach `accepted` through MCP because evaluation is
not exposed.

### Postponed
See `FUTURE.md`: CRDT/multi-writer, automatic placement and remote wake, live trace viewer, in-place
time-travel edits, webhook listener, email/calendar, real chat/voice clients, hosted registry and signed
tarballs, microVM sandbox, an exercised real LLM judge.

### Reliability
- OpenCode works in the folder of its task. It obeys the `PWD` variable, so with a hub started from Git Bash, macOS or
  Linux it read and edited the folder where that shell was.
- A session can be continued after the hub restarts or forgets it: the hub keeps what resumes the conversation, never
  its text. A follow-up through the ensemble hub leaves a receipt, so it is sent and charged once (ADR-0036).
  OpenCode and Cursor can also be continued when the hub dies during their first turn, and each hub keeps its
  conversations apart when its configuration names no port.
- On Windows, Silka closes a process only when its birth also matches. Windows reuses process numbers, so the end of a turn
  could close a program of the user, such as the desktop.
- A second turn that runs or fails no longer shows the answer of the first one as its own.
- When the configuration sets neither, a turn may take 45 minutes and a finished session is kept 24 hours. Agent Rack
  gives 10 minutes and one hour. `npm run setup` writes the new values; it used to write 15 minutes and two hours. A
  synchronous call waits as long as the hub allows, up to an hour, and not 15 minutes.
- CI no longer hangs: on POSIX the benchmark runner kills the whole process group on timeout (a leaked
  grandchild kept the test process alive for hours); `npm test` forces exit and the Linux job has a 25 min timeout.
- `silka review approve|discard --version N` now parses `--version` (it never did).
- The TUI "redirect" action imported nothing and threw a ReferenceError; fixed.
- The T6 cross-process wake test has a realistic child startup deadline (assertions unchanged).
- A2A inbox: a bounded poll no longer skips addressed messages when its limit lands inside a journal page.
- A2A send: reusing a message id with other content fails `E_CONFLICT`; it used to answer success with the new
  text while the journal kept the old one.
- A2A accept: a launch lost after the accept was recorded can be resumed by its accepter, exactly once.
- Missions: the default verifier reads the trusted verification where `silka_delegation_status` returns it, and
  requires its outcome to be `passed`.
- Launches: `read-only` reaches each agent in the mode it understands (`plan` for Claude Code, OpenCode and Cursor).
  Rack ignores a mode it does not know, so those workers used to run without any restriction.
- Durable launches: a retry recovers a launch whose process died while preparing the worktree, and a launch
  without a run also works on a dedicated hub.
- Publication credentials are withheld from launched agents only, not from the hub, task checks or recipes.
- `silka metrics baseline` prints recorded metrics only; it used to print invented numbers without saying so.
- Hub: an older hub that is still running is recognised by its command line, so a second one does not adopt its runtime.

### Code quality (lint ratchet, `docs/lint-baseline.json`, `npm run ratchet` in CI)
- tsc strict + checkJs over all of `src/` and `shims/`: 5586 errors → 0 (JSDoc types only; no `any`,
  no `@ts-ignore`, no double casts).
- eslint over `src/`, `shims/`, `scripts/`, `test/`: 53 findings → 0 with `no-shadow`, `consistent-return`,
  `prefer-const`, `no-unused-vars`, `import-x/no-cycle`, `import-x/no-unused-modules`; 0 suppressions.
- Static import cycles 59 → 0 by moving code to leaf modules; 155 unused exports removed and the code that
  became dead deleted.
- New dev dependency: `eslint-plugin-import-x` 4.20.0 (pinned).

### Known limits
- Linux CI is the portability check; the Windows suite had one load-sensitive test (T6) before its deadline fix.
- Benchmarks are single-machine, single-run; no outcome improvement is claimed for any experimental feature.

## Delivery version (2026-11-22)

Stabilisation of the platform and closure of gaps against similar tools (gentile- ai, Driver).

### Diagnosis and environment
- `silka doctor`: diagnosis of only reading the environment (hubs, brides with old code, CLIs, worktrees
  orphaned worktrees and allowed worktrees). Use `--json` for the manager.
- `silka setup`: detects the installed agents and prepares the effective config of Silka.
  `--apply` writes only in the Silka folder and never in the user's global config.

### Context of agents
- Decision, learning and preference memory, injected by scope (max 2 KB).
- Role skills (implementer, reviewer, verifier) in `.silka/skills/`, injected with a size cap.
- Notes per session, paid and volatile; conflicts become a state of work and not repeated notes.

### Models and revision
- With OpenCode 2, `silka models` and the selector show and search the name OpenCode gives a model, not only its id. Hy4.1 flash
  is served as `opencode/hy4-flash-free`, so it looked missing.
- Rating of models by role and task size (`.silka/routing.json`, `silka routing show`) with registration of
  model that ran each task. Without the file the cycle does not change.
- Automatic review (off by default): independent reviewer, read-only; a serious finding
  increases the card's risk to high and approval awaits review.

### Security
- The agents launched by Silka do not create other agents (depth limit on the bridge), do not see other tasks
  and do not receive `.env`, keys or `~/.ssh`. Each blocked attempt was repeated and told the manager.
- `.env` is only copied to the worktree if the repo explicitly declares it; `.env.production` and keys
  are never copied.

### Workspace
- Versioned `silka.json` recipe: `setup`, `run`, `archive`, `copy`, `ports`, `runMode`, `shell`. Port range
  per task and `SILKA_*` variables. `silka workspace run|stop|ls|archive` closes the process tree on Windows
  before deleting the worktree.

### Quality and measurement
- `evals/`: quality suite with an accuracy floor that blocks merging, graders by code and by rubric, and batch submission
  via the Batch API (`docs/evals.md`). Runs offline with a fake model.
- Manager token benchmark with real provider usage (`docs/benchmarks/`). The first measurement with a
  free model does not meet the 70% target and its quality is not valid; the runner was fixed, but the rerun
  has not happened yet.
- Now-determinist load-sensitive tests (ephemeral ports, simulated watches, wait with a height).

### Known pending
- Rerun the measurement with the fixed runner and archive the `token-benchmark` change.
- The `bridge-code-mode-only` change remains unimplemented (0 of 7 tasks).
- The reviewer's read-only mode is passed to the hub, but it is not verified that each agent applies it; the
  security guarantee is checking that the worktree stayed the same.
- Evals with a real model: the OpenCode adapter already runs on Windows (shell, stdin prompt, tree kill).
  The exact smoke suite with `opencode/hy4-flash-free` gave 6/6 with real provider usage
  (376,733 input tokens, 3,520 output, 0 USD). The rubric suite has not run yet with the real judge, so it
  has not measured its accuracy against good and bad answers.
- Cursor cannot be checked from Silka (do not load the MCP in headless mode in the development machine).
- An agent with shell could still invoke the CLI `agent-rack` directly.

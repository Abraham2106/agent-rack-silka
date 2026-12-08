# Bugs of 2026-11-21: record of flaps, supervisor and hub boot

Found when you launch 9 real tasks (compare Composer 2.5 vs Hy4 flash) after restart the computer.

## BUG-01 · The tests filled the actual record of repos (and% TEMP%)

**Symptom:** 9 tasks remained in `planificada` forever; the hub supervisor did not start any.

**Cause: ** `launch` records the task repo in `<config>/task-repos.json` (`a025ac0` fix, so that the
The tests create temporary repos and call `launch`, but did not isolate
`SILKA_CONFIG_DIR`So they wrote in the configuration. **real** of the user. In few runs of `npm test`
the record reached **365 temporary repos **, and the supervisor, in each cycle, went through all with operations
of git syncrones: the cycle never ended and nothing started.

In addition, the tests never erased their temporary repos: there were **3425 `silka-*` folders in `%TEMP%` (~ 330 MB) **.

**Arreglo:**
- `test/setup-env.mjs`, loaded with `node --test --import` gives each test process a `SILKA_CONFIG_DIR`
  temporal propio. Ninguna prueba toca `~/.config/silka`.
- Hand-cleaned record (365 → 1) and time folders deleted.

**Pending: ** that each test erases its time-repo at the end (`t.after`), and that `listTaskRepos` ignore
repos within `os.tmpdir()` except in tests, as a second barrier.

## BUG-02 · The supervisor took off sessions of discarded tasks

**Symptom:** a session of Cursor (`b5addbd2`) continued to work on the worktree of an already discarded task.

**Cause: ** `startPendingSessions` leaked through `awaitingHubSession && worktreePath` without looking at the state.
A discarded task before starting kept `awaitingHubSession: true`.

**Fix: ** only starts tasks in `planificada` or `esperando_dependencias` (RR-03 test).

## BUG-03 · The supervisor swallowed his mistakes and could stay hung

**Cause: ** `catch {}` empty in the cycle; if a call to the hub did not respond, the cycle was "in progress" for
and the next ones were left unannounced.

**Fix: ** errors go to the hub log (`<config>/hub.log`, new; the hub console is minimized); a
cycle of more than 2 min is hung and reconnected; a task that does not manage to boot `startError` and
It doesn't block the others.

## BUG-04 · Multiple hubs after restarting the machine

**Symptom:** there were 3 live `silka hub` processes; only one had the port, but the supervisors and
despachadores de **todos** They ran and competed (it breaks the invariant of a single writer, I-6).

**Cause:** `ensureHub` did not take a lock. After a reboot, every client (the Claude, Codex, Cursor, and OpenCode bridges,
TUI) saw "no hub" at once and raised yours.

**Arreglo (fase 1):** `src/silka/hub-owner.mjs`.
- Owner registered by port: `<config>/hub-<puerto>.owner.json` with pid and process start time (contra
  PID reuse). `startHub` claims it under a lock before starting supervisors; if another hub is running,
  says which one (pid, since when, log) and it doesn't start anything. When you leave the record if it's still yours.
- Start Candidate in `ensureHub`: Under the same lock, only a client decides to launch the hub and leaves a
  The others wait for it to appear. If in 20 s the hub is not registered, another client can relaunch it.
- Tests: `test/hub-owner.test.mjs` (second rejected, dead or reused pid, 6 hubs at a time → 1,
  6 customers in `ensureHub` at once → 1 lance, live owner → is expected).
- **Real test: ** 5 processes call `ensureHub` at the same time against a test port (18999, temporary config):
  queda **1** Hub new alive and the 5 receive the same agent-rack. Un `silka hub` manual con ese hub vivo
  "There is already a hub of Silka in port 18999 (pid...); it does not start" and comes out with code 0.
  The original scenario was not repeated (reboot of the team with several brides).

## BUG-05 · `ECONNRESET` when launching several tasks together

**Symptom:** `silka.launch` of 9 tasks fails with "The connection to the hub was cut off during callTool"; the
supervisor luego arranca las que faltan.

**probable cause: ** related to BUG-04 (several hubs) or to create 9 worktrees synchronically within the
bridge.

**Reproduction with a single hub (phase 1): ** `scripts/repro-bug05.mjs` does the same as `silka_execute` on the bridge
(client to the hub + `launch` with `callHub`) on a disposable clone of the repo, against a test hub (port
18999, config temporal) con agent-rack real.
- 9 tasks with quick setup: `launch` took 15 s, and the client process was blocked for up to 11.2 s at a time
  (worktrees and synchronous setup), **sin** `ECONNRESET`.
- 5 tasks with an 8-second setup (`--setup-s 8`): stalls up to 13.8 s and **`ECONNRESET` in 3 of 5 cases**
  `createSession` ("The connection with the hub was cut off during createSession"). **Reproduced with one hub.**
  Cause: the `launch` runs setup and creation of worktrees synchronically in the bridge process, between
  calls to the hub; if the process does not attend the connection about 12 s or more, it is cut. It is the same family as BUG-11,
  But on the bridge.
- **Find new in that run: ** the bridge `launch` and the hub supervisor started **las themselves
  tasks at once**: setup repetido y **two meetings of the staff member** for 2 of the 5 tasks (see list of
  agent-rack sessions). It broke the invariant of a single writer.

**Arrangement of what was found: ** claimed to boot per task (`startingBy: {pid, at}`, under the lock of the store):
who prepares and starts a task demands it first; if another living process has it (less than 10 min), it leaves it.
Release when creating the session or failing. `test/start-claim.test.mjs` test: 3 processes at a time over 6
tasks → 1 session per task (without the claim, 3 per task). Repeat the actual running of 5 tasks with setup of 8 s:
one session per task, unduplicated, and this time without `ECONNRESET` (the hub took 4 of the 5 setups).

**Earrings (unfixed): ** the bridge `launch` continues to do synchronous work (worktrees and, if you win the
claim, the setup) and with slow setup can cut your connection. Proposal: that with hub the `launch` only record
and create worktrees, and leave a set and session to the hub supervisor (who already runs them in separate process).
returns `silka_execute` (tasks in `planificada` without `sessionId`), so it was not done here.

## BUG-06 · An agent wrote on the main repo when his worktree disappeared

**Symptom:** unreviewed changes appeared in the main repo (`silka.d.ts`, `api-schema.mjs`
`version.mjs`, `test/codemode.test.mjs`): the work of the contract task, of an orphan session.

**Cause: ** when dismissing the `tk-3a2871db` task he took off his worktree, but the folder remained (the session had it
open) without `.git`. The session continued to work there; as the worktrees live * inside * of the repo
(`.silka/worktrees/`), git uploaded from the folder and found the main repo, and the agent wrote on it.

**Arreglo:**
- worktrees live **outside the **: `%LOCALAPPDATA%\silka\wt\<repo>-<hash>\<id>` in Windows,
  `~/.local/share/silka/wt` in the rest (`src/silka/paths.mjs`, `worktreesBase`).
  Main repo. The same for the temporary worktrees integration. ADR-0005 amendment.
- `isValidWorktree`: before you start the agent, check or resume it to repair, Silka checks that the
  worktree remains valid; otherwise, it blocks the task with the motive and runs nothing (FR-TK-11).
- If a task is discarded as long as the hub creates its session, that session is cancelled in the act.
- Tests WG-01…04. Confirmed on Windows with a real worktree and linked `node_modules`.

## BUG-07 · The tab gave "pass" even if the setup failed

**Cause: ** the tab only looked at the evidence to verify and accept. If the setup failed, check or run and the tab
`pass`: "list for review" without having tried anything. In addition, to verify the evidence of the check
**overscribia** the situp instead of adding.

**Fix: ** a failed setup retests the tab, and the setup and verify evidence is added (WG-03, WG-07).

## Setup al crear el worktree

Before, the setup ran only before checking, so the agent worked without dependencies.
worktree, before starting the agent (by default links `node_modules` if the log matches the rep file
If it fails, the agent does not start and the task remains in `verificacion_fallida` with the
Error in your tab. Verify only repeats the setup if you changed the log print (root and a level, e.g.
`sdk/`). Tests WG-05…07.

## Note on registration

The second barrier is already: `registerTaskRepo` and `listTaskRepos` ignore repos under `os.tmpdir()` unless the
It was necessary because the worktrees agents, created before the
arrangement, run `npm test` with the old `package.json` and refill the record (321 entries).

## BUG-08 · No isolated task could start after moving the worktrees (it was introduced by BUG-06's arrangement)

**Symptom:** all tasks remained in `planificada`. agent-rack refused to create the agent's session with
`Workspace path '…\silka\wt\…' is not within allowedWorkspaces`.

**Cause: ** BUG-06 (`b3595a7`) arrangement moved worktrees to `%LOCALAPPDATA%\silka\wt`, but agent-rack
just create sessions within `allowedWorkspaces`, which had only the user folders.
because the tests use a false hub that does not apply that list, and the manual test on Windows did not create a
Officer session: it was checked without covering the essential step.

**Fix: ** when starting, the hub generates an effective config for agent-rack (in the Silka config folder,
sin tocar `agent-rack.config.json`) que agrega a `allowedWorkspaces` **solo** the folder of worktrees de Silka;
si ya estaba cubierta, no cambia nada (AW-01…04).

**Real test: ** `npm run e2e:worktree` (`scripts/e2e-worktree-session.mjs`) creates a worktree in the folder
Silka, start agent-rack real in another port with effective config and create a real agent session.
`--sin-arreglo` reproduces the original error; with the arrangement the session is created and finished.

## How to prevent a recurrence

A change that touches how tasks are created, started or verified (worktrees, setup, supervisor, hub, config
de agent-rack) **not tested** before you declare it checked you have to
running `npm run e2e:worktree`, which creates a real agent session. If it didn't run, it is said explicitly.

## Launch of 9 tasks after BUG-08 (4 a Cursor `composer-2.5`, 5 a OpenCode `opencode/hy4-flash-free`)

Order of the events, to have as reference:

1. First release (4 with `scripts/silka-launch.mjs --max 4`): the 9 tasks remained in `planificada`.
   The running hub was before `6d83db5` and continued to reject worktrees by `allowedWorkspaces` (BUG-08).
   A hub ripped before a **no arrangement is taken by **: it has to be reinitiated.
2. The 9 were discarded with `requestDiscard` (its worktrees and branches were deleted without emptying the `node_modules`
   the main repo) and the old hub was closed with the agent-rack server that it started. `bridge` are not touched.
3. Relanzadas con ids nuevos (`-2`) and without a Silka (`--max 9`): 5 arrancaron y 4 no.

### BUG-09 · A task without change and with the fall session reached the tray as "pass"

**Symbol:** `ui-escenarios-2`, `iw-escenarios-2`, `rl-escenarios-2` y `tk-escenarios-2` pasaron a
`lista_para_revision`, riesgo bajo y verify en `pass`, con **0 archivos cambiados**. The sessions of the OpenCode de
`rl` and `tk` lasted 9 s and 12 s and ended with `exit code 1`.

**Cause (confirmed in part): ** `npm test` passes over an untouched worktree, and that is taken as success.
check that there is a diff or that the agent's session ends well. `ui` and `iw` do not have `hub.log`
that his session would start; no further investigation was carried out.

**Risk: ** an empty tab seems ready to approve. It is what `reliability` says to avoid (the state depends on
real evidence, not that the check does not fail). Detected by hand, looking at `git status` of each worktree.

The 4 tasks were discarded and relaunched (`-3`).

**Arrangement (phase 1 of the stabilization plan):**
- The supervisor keeps in the task how the session ended (`sessionOutcome`: `completed`, `failed`;
  `cancelled` or `desaparecida` if it is no longer in the hub) and a detail.
- agent-rack marks `completed` even if the agent ends with error: with a non-existent model, OpenCode leaves
  `status: completed` and a `result` event with `is_error: true` ("Model unavailable").
  the log once at the end of the session and, if the result is a mistake, gives it by `failed`. Seen with agent-rack real.
- `finishAgentTurn` adds `session` evidence (ok only if `completed`) and `diff` (without changed files → fails,
  except `allowEmptyDiff: true` in the task). If any failure, no setup is run, check or accept.
- With the fall session there is no automatic repair (the session does not resume alone): `verificacion_fallida`.
  No change and with the session well, the agent is asked to deliver (if repairs remain).
- `card.mjs`: `allOk` = all items of evidence ok (before only setup, check and accept).
- Finding the actual test: the agent's shim writes `.silka/tasks.json` on the worktree. In a repo that does not
  ignore `.silka/`, the empty task was "pass" with that file as change (and `git add -A` of the mixture would have
  When creating worktree, Silka adds `.silka/` to the `info/exclude` of the repo (local, non-versioned).
- Tests: `test/session-evidence.test.mjs` (failed, cancelled, missing, `is_error`, unchanged, `.silka/`;
  `allowEmptyDiff`, successful delivery, `allOk`).
- **Real test: ** `npm run e2e:ciclo` (`scripts/e2e-task-cycle.mjs`, new) start agent-rack real in another
  port, launches tasks in a disposable repo and runs the hub supervisor with real agents (OpenCode,
  `hy4-flash-free`). Scenarios: `entrega` (passed session, diff, and verification checks), `vacio` (failed the diff check; verification did not
  run) and `caida` (non-existent model → `failed`, fail, check without running): the three OK. `npm run e2e:worktree`
  also OK.

### BUG-10 · agent-rack session limit and retries every ~2 s

**Symbol: ** `agent_session_create: Maximum concurrent sessions limit (5) reached`. With 9 tasks, 4 expected and
The supervisor retried every ~ 2 s per task; `hub.log` was filled with equal lines for about 2 minutes.

**Cause: ** the 5-top is agent-rack, not Silka and remove `maxConcurrentTasks` does not change.
no conoce ese tope: lo descubre fallando.

**Pendant (not fixed): ** that the supervisor respects the session limit without retrying blind (wait with
back or count live sessions) and that does not repeat the same error in the log. To run more than 5 at the same time there are
to raise the limit of agent-rack, user decision.

### Nota sobre BUG-05

With a single hub and the already reinitiated hub, the launch of 9 **no** tasks gave `ECONNRESET`. It is an observation
of a single attempt, not a proof that BUG-05 is solved.

### How did one find out that the tasks were over?

`scripts/silka-launch.mjs` comes out as soon as the tasks start, so no one gets notice at the end.
It is seen with `silka task ls` and `silka review ls`. To decide whether the script should wait (`waitAll`).

## BUG-11 · The check ran inside the hub and frozen it

**Symptom:** with a long check (`npm test`, ~ 3 min with setup) the hub stopped responding, the connection fell
of the supervisor with agent-rack (`fetch failed`, `MCP error -32000: Connection closed`) and the 2-min watchman
could be hung. Reproduced with `npm run e2e:ciclo`: a 25 s check left the hub process
quieto 25,8 s (pausa máxima del bucle de eventos) y aparecía `Connection closed`.

**Cause: ** the hub supervisor ran setup and checked with `spawnSync` within its cycle. Meanwhile, the
The process did not attend to anything: neither the SSE with agent-rack, the timers, nor the other supervisors.

**Arreglo:**
- `src/silka/tasks/jobs.mjs` (pitcher) and `job-worker.mjs`, (separate process): the hub supervisor launches
  `node job-worker.mjs <setup|verify> <repo> <task>` and follows; the process runs the same code before and leaves
  the result in the store of tasks. The cycle lasts milliseconds even if it verifies it late minutes, so the
  A 2-min watchman (who looks at the duration of the cycle) no longer sees it.
- One job per task at a time. The process leaves its mark (`job: {pid, startedAt}`) on the task; after
  restart the hub, a `verificando` task without a tab whose process no longer lives; if you live (same pid and
  hora de inicio), se espera.
- The agent's session is created when the setup ended (later cycle). A failed setup leaves the task in
  `verificacion_fallida` as before.
- Outside the hub (tests, `silka task verify`) everything is still online, as before.
- Location: `readProcessStartMs` in Windows returned the time run by the time spindle (6 h in
  UTC-6): the literal `[datetime]'1970-01-01Z'` was read at local time. All living pid seemed "reused"; it affected
  to the detection of `lock.mjs` raging locks. Now use `DateTimeOffset`.
- The following limit: each check command has a top of 120 s (`verifyTimeoutMs`); a longer check fails
  It doesn't change with this arrangement.
- Tests: `test/jobs.test.mjs` (the cycle does not wait when verify or setup, failed setup, interrupted check
  Relay, mark with pid vivo/reusado, `startTaskSupervisor` without breaks, real start time).
- **Real test: ** `npm run e2e:ciclo` with the four scenarios: maximum process pause 72 ms during the
  check 25 s (before 25 790 ms) and without `Connection closed`. With `--escenarios lento --verify-s 150` (check
  150 s in two sections, more than the 2 min guard): pass sheet, maximum pause 98 ms, no cycle-hanging notice.

## The hub was closed only by running `silka hub` in a terminal (plan item 4)

**Symptom:** `node src/silka/cli.mjs hub` in a terminal was immediately released, while agent-rack directly did
quedaba vivo.

**Reproduction (test port 18999, temporary config):**
1. **Runtime viejo con pid reusado.** agent-rack deja `~/.config/agent-rack/runtime/sse-<puerto>.json` con su
   pid; after a sudden shutdown or reboot the file remains and that pid becomes from another process. `hubStatus`
   I was just looking for the pid to exist: with the pid of `explorer.exe` in the file, `silka hub` printed
   "Hub is already in operation... (pid 16028)" and it came out with code 0. agent-rack direct did start (free port).
2. **agent-rack orphan.** Con un agent-rack I live without a hub (straight-off, or his hub died and he didn't),
   `silka hub` said the same thing and went out: no one was running the supervisors.
3. **Oother hub vivo** (e.g. the minimized one that lifts `ensureHub`): it came out with an easy line to overlook.
   With BUG-04 now says what hub is (pid, since when, log).

At the terminal of the panel, a healthy hub in a free port was left alive for more than 8 minutes; no other cause was found.

**Arreglo:**
- `runtimeAlive`: the runtime counts as alive only if its process started shortly before writing it
  (`createdAt`); a reused pid does not count. The starting time check is cached by pid + date.
- If agent-rack is alive and your parent process is a live `silka hub` (previous code, no owner registration),
  the new hub does not compete and says so. If the father died, **adopta** that agent-rack: starts the supervisors,
  Watch your pid and, when it's over, write it down on `hub.log` and close.
- The hub notes on `hub.log` why it closes (agent-rack finished, with code or signal).
- Tests: `test/hub-runtime.test.mjs`.
- **Real test: ** with the fake run (`explorer.exe` pid) the hub now starts agent-rack and stays
  alive. With an orphan agent-rack directly ripped off, `silka hub` adopts it ("agent-rack already ran without a hub;
  "), he stays alive and, by killing that agent-rack, closes with the motif on the log.

### BUG-10 · fix (phase 1)

- When you run into `Maximum concurrent sessions`, the hub stops asking for sessions (create or resume to repair)
  during **30 s** and is told by **una alone vez** in `hub.log` ("agent-rack does not give any more sessions...; each session is retried.
  30 s "); when there is a quota again, it says it (" it has a quota "). The tasks are still in `planificada`.
- Any other boot error is recorded once per task (just like `startError`), not in each cycle.
- It does not change the cap: it is still agent-rack (`security.maxConcurrentSessions`, 5).
  usuario.
- Tests: `test/session-limit.test.mjs`.
- **Real test: ** `node scripts/e2e-task-cycle.mjs --escenarios entrega,vacio --max-sesiones 1` (agent-rack real
  with top 1, two tasks): the second one waited, a single top notice on the log, then "again has quota" and
  ambas terminaron con su ficha correcta.

## Reuse the id of a discarded task (plan item 6)

**Symptom:** relaunch with the id of a discarded task given `E_CONFLICT: La tarea X ya existe.`, without saying that
was ruled out or what to do (that's why the redeployments used `-2`, `-3`).

**Arreglo:**
- Clear message: if the old woman is discarded, she says and proposes another id (`X-2`) or replace it; if she is alive,
  it says its state and that only a discarded one can be replaced. A plan that repeats an id is also rejected with
  motivo.
- `silka task run --reemplazar` or `replaceDiscarded: true` in `silka.launch` (with
  `isolate: 'worktree'`). The old one is preserved with its history as `X~reemplazada-<n>` (`replacedBy: X` and is
  they clean up remains of their worktree or branch.
- Tests: `test/task-ids.test.mjs`. Live test: `e2e:ciclo --escenarios entrega` and `e2e:worktree` passed after
  the change (do not exercise the replacement itself; the replacement was only tested with automatic tests).

## Real test to mix with Codex and Cursor (after phase 1)

`npm run e2e:ciclo` now continues to the end: the passing chips are **approved as human ** (the same
service that the tray) and the **real merge supervisor** merges them into `main`. The test covers
**Codex** (`gpt-6.1-sol`) y **Cursor**, y un **choque**: two tasks create the same file and the second must
When you mix, get the notice, solve and mix.

### The mixture ran inside the hub and frozen it (like BUG-11)

**Symbol:** with a 25 s check task, the mixture left the hub process still **27,3 s** (rebase, setup
and check on main with `spawnSync` in the mixing supervisor cycle) and its connection fell
(`Connection closed`). In addition, that supervisor swallowed his mistakes (`catch {}`, como BUG-03).

**Arrangement: ** the hub mixing supervisor launches the mixture in the same separate process that setup and verify
(`job-worker.mjs merge`), one by one per repo, and the integration of wave that was "in progress" also
(`job-worker.mjs integration`), without running it at the same time as a mixture. Your errors go to `hub.log` (once).
Real test: maximum pause **77 ms** during mixing of 4 tasks. Tests: `test/merge-jobs.test.mjs`.

### After a crash, the agent never found out and the task was left in `reparando`

The mixture sent the notice with `callHub` directly and left the task in `reparando` without repair pending:
task supervisor did not take it again. Now `failMerge` leaves a repair pending (if there is session and
repairs) with a clear message (for a shock: the files and "runs `git rebase main`..."); the
task supervisor sends it, the task returns to `trabajando` and when finished it is checked again. No session,
is left in `reparando` and decides the human.

**Real test (shock, Codex): ** `choque-a` was mixed; `choque-b` collided (`conflict` in `choque.txt`, Codex
received the notice, made `git rebase main`, resolved (`a` + `b`), passed the check, rerevised, approved another
time and mixed. `main` was left with the two delivery commitments.

### The tasks waiting for quota did not advance (and the mixture would have ripped them off without agent)

**Symptom:** with 4 and 6 tasks, the last 2 remained in `planificada`: only the tail was programmed to
and the mixture, which runs with `preferManual`I would have passed them to `trabajando` **without session
del agente**.

**Arrangement: ** the task supervisor program the tail in each cycle (a task that goes on to review releases quota).
Each task keeps how it starts (`startMode`: `hub` or `manual`) and `schedule()` respects that, it is called the
calls it. Tests: `test/task-queue.test.mjs`.

### "Soft worktrees cap" warning in each cycle

It was repeated every 400 ms (70 lines in a run) and counted as excess the approved tasks or in a merge queue,
They keep their worktree on purpose. Now it is warned once by situation and those do not count.

### Cursor without quota with your default model

The Cursor session ended `failed`: "You're out of usage. Switch to Auto." Silka detected it well (BUG-09).
`auto` model works; the e2e uses it by default (`--modelo-cursor`). It is from the account, not from Silka.

### BUG-05: the bridge launch no longer setup or create sessions

Con hub (`silka_execute` en el bridge, `silka task run`, `scripts/silka-launch.mjs`) el `launch` solo registra
the tasks and creates their worktrees; the setup and the session of the agent are made by the hub supervisor in separate process.
During the launch the bridge does not call the hub, so there is no connection to be cut. `silka.launch` with
`isolate: 'worktree'` returns tasks to `planificada`, without `sessionId` (the hub starts them in seconds).
Test: `node scripts/repro-bug05.mjs 5 --setup-s 8` (the case that you previously gave `ECONNRESET` in 3 of 5): no error and
maximum process pause 25 ms; `--como-antes` repeats the old launch. **Not tested by MCP real: ** bridge
This session had previous code; the test calls the same `launch` function that the bridge uses.

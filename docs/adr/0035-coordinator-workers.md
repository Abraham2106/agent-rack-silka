# ADR-0035: The coordinator asks for workers and reads what they deliver

Status: experimental, opt-in.

## Decision

ADR-0034 left a coordinator that wakes, remembers and answers, but cannot get
work done. It now asks and the hub launches. A coordinator session still starts
nothing itself: its request is data in its decision, and the hub admits it
against the grant (ADR-0033), like `silka spawn`.

Opt in per grant. Without `workers` the prompt and the accepted decision stay as
they were:

```json
"coordinator": { "maxAttempts": 3, "timeoutMs": 900000,
  "workers": { "maxActive": 2, "maxTotal": 10, "timeoutMs": 3600000 } }
```

- `maxActive`: workers of this ensemble running at once (default 15, no fixed ceiling: the machine has its own).
- `maxTotal`: requests the coordinator may make in its whole life, new workers and
  follow-ups together (1 to 100, default 10). It stops a loop that makes them one by one.
- `timeoutMs`: how long one worker turn may run before the hub cancels it
  (default one hour). It also replaces Rack's own limit, ten minutes by default.
- `acceptUnsandboxedAgentWorkspaceWriteRisk: true` is required when the grant
  writes with an agent that has no sandbox of its own, such as Claude Code. The
  hub refuses to start without it, by the same safety policy as a connector.

`coordinator.agent` names another agent of the hub for the coordinator, for example a
stronger one to divide and review the work. Without it both use the agent of the grant.
Each agent has its own model in the configuration of the hub.

Workers use the agent and the access of the grant, one prepared worktree each
from the pinned base, and one turn of the shared budget. The hub adds the original
request and the limits of the charter to each task, so that no summary of the
coordinator can drop them.

## Asking

The prompt gains `workers`: `available`, how many may be asked for now, and
`open`, the requests that are waiting or running. `available` keeps one turn back
for the wake that reads the results. When only one turn is left, the hub starts no
worker and no wake until every open worker has ended. A decision may include:

```json
"workers": [{ "task": "complete instructions", "doneWhen": "optional acceptance" }]
```

`doneWhen` defaults to the one of the charter. `submit` may also be a list, because
several workers can deliver before one wake. More than `available`, an empty
task or another field rejects the answer with the reason, as for any other field.

While `open` is empty and no alarm is set, an answer has to leave something behind: a
worker request, a submission, an alarm or a note. Any other one is rejected, and the
same messages come again. In a live window a coordinator wrote in its context that it
had delegated a request, and its answer asked for no worker. The hub knew that nobody
was working, but it accepted the answer. The request waited twelve minutes, until an
unrelated message woke the coordinator. Without one it would have waited for good.

## Launching

1. The decision commits in one transaction: context, cursor and one
   `worker-request` event with its pending request.
2. While the ensemble is not paused, `maxActive` allows it and the hub has a free
   session, the hub freezes the worker prompt and launches the request through
   the delegation ledger, with the event as its idempotency key.
3. A crash at any point resumes the same request: one ledger entry, one operation,
   one receipt, one turn.

A launch that leaves no receipt is retried with backoff, up to ten times. A
request the hub will never admit (budget, policy, expiry) is reported at once.

## Reading

The hub reports to the journal, and those events wake the coordinator:

- `worker-finished` (source `worker`), once per finished turn of any worker of
  the ensemble, also one started with `silka spawn` or continued by the operator.
  Its text is JSON: `session`, `status` (`completed`, `failed`, `cancelled`,
  `interrupted` or `not-started`), `turn`, `reason`, `commit`, `uncommitted`,
  `files` and `claims`. Git facts are observed by the hub. `claims` is what the
  worker says and proves nothing.
- `verdict` (source `verifier`), when the operator's check (ADR-0012) of that
  delivery ends: `session`, `turn`, `commit` and `outcome`: `passed`, `failed`,
  `not_run` when the delivery itself prevents the check (it changed the named test,
  or it is empty), when no test ran to its end (`no-tests` or `incomplete-run`: often the delivered
  code ended the process) or when the check ran out of time, or `withdrawn` when a later attempt removed a pass. A failure
  also has `failures`: the first three tests that failed, each with its file, name
  and message. In the first real run with a coordinator, `failed` alone cost it a
  turn of four minutes to guess the cause. The delivery runs inside those tests, so
  the message is data: one line of up to 200 characters, without secrets or the path
  of the checkout. It never decides the outcome, and the output hash leaves it out.
  `moreFailures` counts the ones that are not shown: a worker that corrected three of
  six took them for all. With the reason `timeout`, `failures` has the test that had not
  ended. Before, nobody was told, and an ensemble waited five minutes for a verdict that
  could not come. A longer check by the operator replaces it.

`replyTo` names the request when the coordinator made it. The event and the mark
that it was reported commit together, so a restart neither repeats nor loses one.
A session the hub forgot is `interrupted`: its worktree may hold partial work, so
the hub does not repeat it and the coordinator decides.

The first time the hub looks at a ledger, the sessions it no longer knows are
history, not news.

`silka budget` lists the workers with their commit and verdict, and the submitted
commits that still wait for `silka verify`. Rack forgets a session after an hour or
two, and at every restart. `silka verify` then relies on what the hub recorded when
that turn completed, and only for the commit it recorded.

## Talking

Everything a worker learned used to pass through its final answer. Now it can also write
to the journal from its worktree, and read what is for it:

```
silka post <note|question|decision> "<text>" [--to <task-name>]
silka inbox [--wait [<eventId>]]
```

- A post is one event with source `worker`. It cannot launch, approve, submit or stop
  anything. Who wrote it comes from the worktree and the delegation ledger, never from an
  argument. A post has at most 1000 characters and a worker makes at most 20.
- A `question` wakes the coordinator, also one for a teammate. A `note` or a `decision`
  costs no turn: it takes a free place in the next batch that something else causes, and
  waits for another one when there is none.
- The coordinator may answer with `decide`: one text or a list. A long one is stored whole,
  and prompts show its first 1000 characters. That alone does not count as leaving work behind.
- The agent that checks a delivery is told nothing of this, so that its opinion is its own.
- When the hub starts or continues a worker, its prompt has the decisions and the posts for
  its task that it was not given yet: at most 1500 characters, the newest first to stay,
  introduced as words of teammates and not as orders. They are frozen with the prompt, so a
  retry repeats them. A running worker sees new ones only when it runs `silka inbox`.
- That prompt also names who works at the same time, each with the first words of its task, so that
  nobody edits the files of another.
- What the operator writes to the coordinator is for the coordinator. A `note` or a `question` of the
  operator is in no prompt of a worker, and `silka search` and `open` do not show it to one. The
  coordinator is told to use it and not to repeat it, unless the operator asks to pass it on. To reach
  everybody the operator posts a `decision` or a `rule`. This is what Silka hands out and not a wall:
  an agent that can read the files of this computer can read the journal too.
- `silka inbox --wait <eventId>` ends when somebody else wrote after that event, or after 90
  seconds, which is less than agents give a command. In the first run with a real question the
  answer came in 16 seconds, and the worker spent them and more reading the source of Silka to
  learn how to wait. The event makes it safe: an answer that came before the wait counts.

The first prompt gives the command as `node "<path of cli.mjs>"`, because `silka` may not be
on the PATH. The agent needs permission to run it: in Claude Code, allow it in the template.
The Codex sandbox cannot write to the journal, and reading needs its lock too. A grant with
`allowCodexCommits` gives its workers another way, described below in "The environment of a
Codex worker". Without it both commands fail at once and tell the worker to use its final answer.

When the Codex configuration of the user has an automatic reviewer of approvals
(`approvals_reviewer = "auto_review"`), a worker can also ask to run one command outside the
sandbox. In a real run the reviewer allowed `post` and `inbox`. In another one a worker took a
browser process of the day before for its own and got leave, twice, to close it. So the sandbox
is then a limit that a reviewer can lift, not a wall. `SILKA_CODEX_ESCALATION=0` in the `env` of
an agent starts its turns with `approval_policy="never"`. Read-only turns, such as the ones of a
coordinator or a checker, always start that way.

## Commits from the Codex sandbox

Only a commit can be checked, and a Codex worker cannot make one. A linked worktree
commits into the `.git` folder of its repository, which Codex keeps read-only. On
Windows its sandbox is also another user, and Git refuses the folder of a stranger.

`"allowCodexCommits": true` in a grant opens what a commit needs, for the workers of
that ensemble that may write, on every turn. It is off by default. The hub adds it to
the session it starts, not to the configuration:

- `writable_roots` with `worktrees/<name>`, `objects`, `refs/heads/silka` and
  `logs/refs/heads/silka`, all inside `.git`. It replaces a list of the user's own
  Codex configuration. Listing `.git` itself does not work.
- `safe.directory` for that worktree, in the environment of the worker.

In the real sandbox on Windows, a commit with this access succeeded. Moving `master`,
creating a tag, and writing to the configuration, the hooks or another worktree were denied.
Codex leaves entries in the permissions of those folders, but a later run without the
option was denied in all of them.

What the operator accepts with it:

- A worker can delete or damage stored objects, which is the history that no other
  copy has, and can move the branches of other workers under `silka/`.
- A worker can point its worktree at settings of its own, and a setting can name a
  program. Silka checks that link before it runs Git there, and then the delivery has
  no commit. A person or an editor that runs Git in that worktree has no such check.

The hub refuses to start with the option for another agent, for read-only access, or in
a repository with `extensions.worktreeConfig`, where that check would not be enough. A
child cannot have it when its parent does not.

## The environment of a Codex worker

In a real run on Windows, 14 of 25 minutes went to the sandbox and not to the work. No page
answered in the browser, so four corrections were written blind, and with the way out closed the
workers could not tell each other anything. Telling them to avoid the browser made it worse. The
hub now prepares what the sandbox takes away, for the same workers and on the same turns as the
access above, and nobody has to ask for it:

- **A mailbox.** A folder of its own under `worker-mail` in the configuration of Silka, writable
  for that worker only and named in `SILKA_MAILBOX`. `silka post`, `inbox`, `open` and `search`
  leave their request there and the hub answers in about a second. The folder says who writes, as
  the worktree does elsewhere. The hub reads the request as data, with the same limits, and takes
  each one once. Nothing in the sandbox needs Git for it, which refuses the worktree there.
- **A browser that answers.** Chrome starts a sandbox of its own, which cannot start inside the one
  of Codex on Windows: it opens, and no page ever loads. A small launcher starts the installed
  Chrome or Edge with `--no-sandbox` and ends it when it ends. The page is still inside the sandbox
  of Codex. The launcher is built once with the C# compiler of Windows, from a source in `shims/`.
  `CHROME_PATH`, `CHROME_BIN` and `PUPPETEER_EXECUTABLE_PATH` name it, unless the operator set
  them. For a variable of the project, write `"MY_BROWSER": "silka:browser"` in the `env` of the
  agent. So the code that is delivered never needs that option. The task says so in one line.
- **Quick commands.** Before every command on Windows, Codex checks the permissions of the programs of
  its desktop app, file by file: 4987 files and 7.3 seconds on average over 428 commands of one day,
  and it repaired none. It looks for them in `LOCALAPPDATA`. A worker uses none, so its Codex gets an
  empty folder there (`worker-local`), and `shell_environment_policy` gives its commands the true
  value. The same command took 7.8 seconds before and 2.3 after, with the same permissions.
- **No way out.** With messages inside, nothing of Silka needs the automatic reviewer, so these turns
  start with `SILKA_CODEX_ESCALATION=0`. Set it to `1` in the `env` of the agent to open it again.

In the real sandbox `post` and `inbox` worked, and six browser tests passed that had hung before.
What stays is the price of the sandbox itself: about two seconds for each command on Windows,
whatever it does. The `unelevated` mode of Codex takes one second, but there Node cannot start
another process, so no test runs.

In the next run three things still cost time, and none was the fault of the browser:

- The check refused correct code. It ran without `ProgramFiles`, where Windows programs look for a
  browser. The check now keeps `ProgramFiles`, `ProgramFiles(x86)` and `LOCALAPPDATA`, which hold no
  secret, and the task says which variables a check keeps.
- A worker stopped twice at a test that it could still fix. Its task now says that it can try as often
  as it needs, and that unfinished work usually comes back to it.
- A test that never ended printed nothing, and the worker waited for it three times. The hub adds
  nothing for this: how to work is the worker's own (ADR-0011), and a check already names such a test.

Each fix changes the environment or states a fact about it. None is a rule on how to solve a task, and
two older sentences that were rules became facts: how long a message is, and whose files are whose.

## Work that was not committed

A worker can stop in the middle: its time is over, its account is out of usage or its hub
died. The hub then saves what is in the worktree as a commit on top of its `HEAD`, and the
report names it as `kept`. The files, the index and the branch of the worktree do not
change. Nobody has checked that commit, so it is not a delivery and `submit` does not
accept it. Another worker can merge it and go on.

It is needed because the coordinator only reads commits. In the first real task two
workers were stopped after ten minutes with five parts written and none committed. The
coordinator would have asked for all of them again, and they passed every test.

The commits stay under `refs/silka/kept/<session>` until somebody deletes them. A normal
push does not send them. They respect `.gitignore` and hold everything else.

## Tasks that wait for others

A task may have a `name` and list in `after` the names it builds on. The hub starts it
when all of them passed a check of the operator, not when they were delivered, and its
prompt lists their commits to merge. The worker merges them, so a conflict is its work.
A name follows its worker through corrections, and the last task with a name counts.

`after` accepts only names that exist already or come earlier in the same answer, so two
tasks cannot wait for each other. `workers.open` shows `waitsFor` for a task that waits,
and `workers.named` the state of every name. Nothing brings such a task by itself, so it
does not keep the last turn waiting and does not excuse an answer that asks for nothing.
When its work will never pass, the coordinator ends it with `drop`.

A submitted commit without a verdict does excuse it, because the verdict wakes the
coordinator. `workers.checking` lists those commits. One that its worker already replaced
is not there: the operator can no longer check it. `workers.canSubmit` lists the deliveries that
nobody submitted yet. `submit` accepts only what a worker delivered: a made-up hash, or work that
was `kept`, was accepted before, and the coordinator waited for a verdict that could not come.
Submitting again what already has its verdict leaves nothing behind either. Before this, two deliveries checked one
after the other stopped the ensemble, because the answer to the first verdict was "I wait".

## Checks that start by themselves

A verdict needs `silka verify`, and a person had to run it for every delivery. In a run that ends in
minutes, the ensemble waited for that person. The operator can write the checks in the grant:

```json
"workers": { "check": { "tests": ["test/all.test.mjs", { "file": "test/page.test.mjs", "needs": ["src/page.mjs"] }],
  "protect": ["test"], "minutes": 2 } }
```

When a worker of the coordinator delivers a commit, the hub does what `silka verify` does with those tests, in
a thread of its own and a few at a time, and the verdict arrives like any other one. The coordinator used to submit each commit
first. That cost one of its turns to ask for a check that the operator had already chosen, and a second
one to read the result, while the tasks in `after` waited. Now one turn reads the delivery with its
verdict, and a task that waited for that part starts without any turn. If the check gives nothing twice,
the coordinator is told `check-did-not-run`. How the turn ended does not matter: a commit of a turn that
ran out of time is checked too, as long as its worktree is clean. A commit that no test fits goes to it at once, and it can
still submit one. A test with `needs` runs only when the commit has
those files, so a part can pass before the rest exists. Nothing else changes: the operator chooses
the tests, a commit that changes one of them or a protected path waits for a person, and no agent
can add or change a check. A check that gives nothing twice is left for the operator.
The hub does not start with a path that `silka verify` would refuse, such as `test/` or a `.ts` file.

It is off by default for one reason: a check runs the delivered code with the permissions of the
operator, outside the sandbox of its worker, and now nobody looks at it before. Use it where you
would run that code without reading it first.

## When the account of the workers is empty

Asking for another worker does not help then, and the coordinator did it seven times in two minutes. The hub
now waits by itself, 5, 10, 20 and 40 minutes and then every hour. After each wait one worker goes first: if
it lasts ninety seconds, or ends well, the others follow. Each one continues its own conversation, and when that is not possible
another one starts from what it left. The coordinator is not woken and `maxTotal` does not count these tries,
but each one costs a turn. A clean commit is a delivery like any other. `silka budget` shows the wait and
`silka resume` ends it. The checker has its own account, so it waits apart.

## Work until the goal is reached

An ensemble that runs for days meets failures that nobody is there to solve. With `"persist": true` in
`coordinator`, which needs `workers.check`:

- A coordinator that fails `maxAttempts` times tells a person once and keeps trying, with the same waits. Before,
  a network that was down for some seconds stopped it for good.
- The goal is that one commit passes every test of `check`. The prompt says whether it is reached. While
  it is not, and nothing runs and no alarm is set, the hub wakes the coordinator: at once, and then after growing waits
  until it asks for work again. The third time in a row it also tells a person.
- When it is reached, the journal says `goal-reached` with the commit. The coordinator then hears the verdict, and it may ask for a
  correction: a later commit that passes every test takes the place of the first. It ends when the coordinator answers `finished: true`: the journal says
  `goal-settled` and the ensemble rests until somebody writes to it. A child ensemble ends there too. A coordinator that asks for nothing
  and does not say it is woken once more, and only a second silence counts as the end. In a real run it wrote five defects in its context,
  one of which a hidden test found, asked nobody to correct them, and that silence was taken for the end. Until 2026-12-25 whoever waited for
  the result took the first commit. In two of two real runs the coordinator had written that it would review the commit against the
  request, it was stopped before it could, and tests that nobody had shown it found defects.

The operator still decides how much this can cost: the turns, the expiry and a pause stop it as before. It is off by
default because a coordinator that says that it cannot go on may be right, and every wake costs a turn.

The prompt began with `Coordinate one read-only turn. … Do not launch other agents.` In two real runs the coordinator took that for a
ban on asking for work: it left known defects without a correction, and a parent did not join the commits of its two children for fifteen
minutes, because "this turn is read-only and prohibits launching agents". The first sentence now says what is true: it cannot change
files, and the hub does what its answer asks for.

## What a passed check does not say

In a race, a worker spent eight minutes on one test and ended with a special case that passed it. The
simplest input still gave a wrong answer, and Ctrl+C did nothing. All forty tests passed, and the
coordinator finished without opening the code. The hub now tells it what a verdict covers. It is a
fact and not a step: the coordinator decides whether to read the commit or to ask for a checker.

## An optional checker

`"workers": { "checker": "claude" }` names an agent of the hub that can be held to
read-only. The coordinator may then return `check` with the session of a finished worker.
The hub starts that agent in a new copy of the base, and its prompt names the commit that
was there when the coordinator asked, what the worker was asked for and what to look at. It
leaves out what the worker said about its own work, so that the opinion is independent.

The answer arrives as a `worker-finished` message with `checkOf` and `checked`. It is an
opinion: only a check of the operator passes a task, `after` does not wait for it, and
nobody can continue it. The coordinator reads all of it, up to 6000 characters. In the first
real checks, the result format had no place for a problem with its line and its input. Astra put
them as objects in `files`, which keeps only names, so "One defect found" arrived without the
defect, four times out of four. The hub now turns the whole answer into text. It counts against `maxTotal`, `maxActive` and the turns like a
worker. The grant admits this other agent only for read-only sessions.

## Limits

- The coordinator continues only workers it asked for, and only when they are idle
  (ADR-0036). A worker that ran out of time was cancelled, so it asks for another one.
- The agent of a worker needs permission to commit. Claude Code asks for it even
  with write access: allow `Bash(git add *)` and `Bash(git commit *)` in its template.
  Codex needs `allowCodexCommits`, described above.
- A worker cannot see another worker's files, only commits it is told about.
- Merging and advancing the base stay with the operator.
- Preparing a worktree blocks the hub while Git copies files.
- Child ensembles need `coordinator.children` (ADR-0039).

## Reproduction

- `node --test --import ./test/setup-env.mjs test/ensemble-workers.test.mjs test/ensemble-deliveries.test.mjs`
  simulates a dead hub at every step of a launch and of a report.
- `node --test --import ./test/setup-env.mjs test/ensemble-messages.test.mjs` covers what
  workers write. The sandbox that denies the journal is simulated, and no model runs.
- `npm run e2e:workers` kills a real hub while a worker runs. Its coordinator and
  workers are deterministic processes, not models.
- `node scripts/e2e-workers-live.mjs --live <new-directory> [--model <model>]`
  runs the whole path with Claude Code, and spends real usage. It passed on 24 December
  2026 with Claude Opus 5.6: two workers, one hub crash between the deliveries and
  the checks, five coordinator turns, 317 seconds. The two modules were trivial, so
  it shows that the parts fit together, not how well a coordinator divides work.
- `node scripts/e2e-ensemble-night.mjs --live <new-directory> [--agent claude|codex|opencode] [--model <model>] [--minutes <1-480>] [--load-of <1-480>]`
  spends real usage, with the same agent and model for the coordinator and the
  workers. The default is Claude Code for eight hours. `--load-of 480` puts the
  requests and kills of eight hours into a shorter window. The script posts requests
  across the window, runs `silka verify`, and kills the hub during a worker turn,
  between turns and during a coordinator turn. `report.json` says `passed` only when
  one successful wake read each request, delivery and verdict; processes, receipts,
  reservations and charges agree turn by turn; and every module called done passed
  its pinned test on that exact commit. It covers the recorded window and small
  modules only. A machine that was suspended does not pass.
  On 24 December 2026 it passed with `--minutes 4` and two agents: Codex with
  `gpt-6.3-astra` (four hub crashes, 13 coordinator turns, 5 worker turns, 460 seconds)
  and OpenCode with `opencode/hy4-flash-free` (five crashes, 14 and 5 turns, 1004
  seconds). Each delivered the same three modules, one of them built on another.
  A third window, after the rule above, delivered them too, and the coordinator used the
  rule to say that nothing was left. The audit failed it because the coordinator had
  built one module before its request arrived. The commit was checked again by hand,
  and the audit now accepts that order.
  With Codex the script uses `allowCodexCommits`. Its directory must be outside the
  temporary folder of the system, where Codex may always write. The first Codex window
  above ran inside it, with permissions that the script gave. On the same day a window of
  `--minutes 2` passed outside it with the option alone: three modules, three hub crashes,
  12 coordinator turns and 5 worker turns in 431 seconds.

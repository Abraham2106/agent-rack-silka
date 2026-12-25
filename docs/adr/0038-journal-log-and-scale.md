# ADR-0038: the journal is a log, and the hub never waits for a program

Status: accepted (2026-12-25)

## Context

The run journal was one JSON file that every change read, copied and rewrote. With 10,000 events one
change took 422 ms and one read 150 ms, all inside the only thread of the hub. Git had the same effect:
on Windows only to start a program stops its thread for 40 to 80 ms, and the first read of a new file waits
for the antivirus. With 280 workers the hub noticed the end of a turn after 14 seconds.

## Decision

- New directories use the log backend (`runs.log` and `runs.snapshot.json`). A directory that only has `runs.json`
  stays on it: older versions of Silka may still write there. `SILKA_RUN_STORE=log` converts it once.
- A transaction works on a draft that copies only what it touches (`runs/draft.mjs`). Reads take no lock.
  A writer locks, looks whether the files are still the ones it read, and runs its function again if they are not. So
  a transaction may run twice, and one that also writes outside the journal has to ask for `txAlone`.
- What needs Git or new files runs in other threads (`aside.mjs`), at most one for each processor.
- Each ensemble has its own loop. The end of a turn starts the look at its delivery, or applies its decision, at once.
  Of all the ensembles, one launch goes in each round of the event loop.
- No number of agents is fixed in the code. The grant (`maxActive`, `maxTotal`, `maxTurns`), the free memory and the
  processors are the limits. `maxConcurrentSessions` counts only when the operator wrote another number than the
  one of the example configuration.

## Consequences

- What stays is physical: about 0.5 s for each `git worktree add`, some 0.25 s for Git to compare a delivery, and
  2 to 6 ms for each write that has to survive a power cut.
- Two copies of Git over one worktree can collide on Windows. The hub reads with `--no-optional-locks`, and
  looks again before it records a delivery without a commit.
- `npm run e2e:scale` simulates the agents. It says nothing about the memory or the quota that real ones need.

## Each step, with one ensemble and an idle machine

`npm run measure:steps -- [events in the journal]`, 20 rounds, Windows 11, simulated agents, median and p95 in milliseconds:

| Step | Empty journal | 10,000 events | Goal | What sets the floor |
|---|---|---|---|---|
| Read an answer, check it and store the decision | 16 / 19 | 33 / 39 | 50 | writes that survive a power cut, 2 to 6 ms each |
| Launch three workers | 630 / 750 | 783 / 851 | 1000 | Git makes three copies: starting it takes 40 to 80 ms and new files wait for the antivirus |
| Collect a delivery | 163 / 173 | 183 / 199 | 300 | Git compares the copy with its base and lists its files, both at the same time |
| Prepare the next turn | 3 / 5 | 3 / 5 | 50 | one write |
| A pass without news | 32 / 41 | 31 / 42 | | |

The end of a turn is noticed in 1.1 / 2.4 ms with 300 agents (`npm run e2e:scale`).

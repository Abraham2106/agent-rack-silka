# Plan: stable version of Silka (v1.0.0-beta)

Date: 2026-11-21. Starting state: `silka-roadmap` (= `main` local, `3ec3afe`, without push) integrates 8 tasks
made with Silka; suite 173/173. Stayed out `mq-reorden-vista-2` (manual reorder of the queue: fails its tests and
touched `cli.mjs` and `state.mjs` (out of scope); its worktree remains intact.)
[`docs/bugs/2026-11-21-registry-and-supervisor.md`](../bugs/2026-11-21-registry-and-supervisor.md).

Rule: platform fixes are made directly, not delegated through Silka (the patient is not operated on by itself). No change to the task cycle is considered to be tested without `npm run e2e:worktree`.

## Phase 1 · Stabilize

1. **BUG-09:** the card gives "pass" with a fallen session or no changes. The supervisor keeps how the session ended
   (`completed`, `failed`, `cancelled`, `desaparecida` — terminal states, D); the card adds `session` and `diff` evidence (no changes)
   → fails, except `allowEmptyDiff`); if any fails, verify does not run. `card.mjs`: allOk = all items ok.
2. **BUG-11:** verify ran synchronously inside the hub (~3 min), froze it and dropped its connection.
   Run verify in a separate process; the supervisor launches it and collects the result; the 2-minute watchdog must not
   mistake a long verify for a hang.
3. **BUG-04:** several hubs at a time. Registered hub owner (pid + start time, against pid reuse) and
   startup lock in `ensureHub`; a hub that sees another alive does not start supervisors.
4. **The hub only closes** when running `node src/silka/cli.mjs hub` in a terminal (with agent-rack started directly if it
   stays alive). Reproduce and fix.
5. **BUG-10:** before "Maximum concurrent sessions," wait 30 s before retrying and log once.
6. **Task IDs:** reusing a discarded task's id gave a cryptic `E_CONFLICT`; clear message or `--reemplazar` (flag name kept).
7. **BUG-05:** reproduce `ECONNRESET` when launching in a batch through a single hub.

## Phase 2 · Test MCP Agent Mail (test with output)

It would replace `silka_notes` (a single 139 KB file, 593 notes, ~95% repeated conflict notices).
Verified data: the Python version is obsolete, replaced by `mcp_agent_mail_rust`; HTTP (port 8765) or
stdio; identities per project; `send_message`, `fetch_inbox`, `mark_message_read`, `search_messages`,
`file_reservation_paths` (reservations with TTL, exclusive), `release_file_reservations`; SQLite + repo git.
Unknown: Windows support, deleting messages or emptying inboxes, license.

8. Install the Rust version in Windows, in a separate folder.
9. Try: two agents, send and read, an exclusive reservation that collides with another.
10. Answer: Windows, deleted (volatile notes per session), license, consumption.
11. Decide. If not: own design, one note file per session
    (`<config>/notes/<session>.jsonl`), volatile when the task is closed and read (24 h if the session disappears),
    `silka_notes` without session returns only counts, and conflicts become a state of the task.

## Phase 3 · Integrate Agent Mail if phase 2 passes

12. The hub lifts or detects Agent Mail and records the project of each repo.
13. Identity: the manager and each task (for your id).
14. `silka_notes` → the manager's inbox in Agent Mail, with paged reading.
15. Reservations: when launching a plan, each task's `scope` is reserved exclusively; clash → notice before launching;
    released on merge or discard.
16. Volatility: delete or archive the session thread when its task is closed and read.
17. Migration: Discard the current note file.

## Phase 4 · Wrap up

18. Real end-to-end test (real agent-rack and real Agent Mail): launch, reserve, work, verify,
    card, approve, merge, release.
19. PR `silka-roadmap` → `main` (in draft so far).
20. Tag `v1.0.0-beta`: the version that is used to delegate; development continues on another branch.

## Expected happy path

Spec (OpenSpec) → Claude assembles the plan (scope, deliverable, verify and model per task) and launches it with one
call to `silka_execute` → Silka creates worktrees outside the repo, prepares dependencies and starts up to 4 agents →
at the end of each, verify in a separate process and leave an honest card; on failure, repair with the same agent →
review in the inbox (`silka ui`, `r` key), high risk approved by a human → merge queue with
evidence and culprit search per wave → branch with one commit per task, ready for a PR.

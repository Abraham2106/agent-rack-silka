# Plan: implement the pending spec items with Silka

Date: 2026-11-21. Context: the first attempt (9 tasks at once, comparing Composer 2.5 and Hy4 flash) is
it was stuck by Silka defects itself under real conditions that the tests did not cover: reboot of the equipment,
several programs connected at once and a large batch.
[`docs/bugs/2026-11-21-registry-and-supervisor.md`](../bugs/2026-11-21-registry-and-supervisor.md).

## What can be guaranteed and what not

**Guaranteed after fixes:** the main repo is protected. Worktrees live outside the repo,
Silka does not work on a lost worktree and nothing merges without approval in the inbox. The worst case is no longer
damage code, but waste time and quota with tasks that are stuck.

**Not yet guaranteed: **
1. BUG-04, several hubs at once: it is fixed in step 1.
2. BUG-05, `ECONNRESET` when launching many tasks together: worked around with small batches (step 4).
3. agent-rack's simultaneous session stops: respected by using small batches.
4. Today's fixes had not run with real agents: the pilot proves it (step 3).

## Steps

1. **Fix BUG-04:** one hub per port, with a startup lock and registered owner.
2. **Restart the hub cleanly** and check in `<config>/hub.log` that there is exactly one.
3. **Pilot with 2 small tasks** end to end: setup → agent → verify → card → inbox. If anything
   breaks, it breaks at small scale.
4. **Batches of at most 3 or 4 tasks**, never 9 at once, with the pending spec items:

| Spec | Pending |
|---|---|
| `review-inbox` | FR-RV-07: inbox view in the TUI (`r`, `a`, `x`, `d`) |
| `merge-queue` | FR-MQ-02: manual reorder by a human · FR-MQ-09: merge-queue view in the TUI |
| `code-mode` | FR-CM-01: `silka_search` with the body of the interfaces · FR-CM-04/08: document `isolate`, `setup` and `setupMode` |
| `context-metrics` | FR-ME-01/02: metrics recorded once when closing tasks and merges |
| `hub-connection` | Hub regression tests (environment without harness variables on all paths) |

5. **Review:** read the cards and look only at high-risk or missing ones. Each approved task passes
   through the merge queue and lands its commit.

## When to stop

If the pilot finds a Silka defect (not from the agent's work), the pilot is corrected and repeated before
to move to batches. No batch is launched while there is an open platform bug.

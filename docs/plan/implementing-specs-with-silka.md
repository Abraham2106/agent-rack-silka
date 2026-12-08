# Plan: implement the earrings of the specs with Silka

Date: 2026-11-21. Context: the first attempt (9 tasks at once, comparing Composer 2.5 and Hy4 flash) is
it was stuck by Silka defects itself under real conditions that the tests did not cover: reboot of the equipment,
several programs connected at a time and a large lot.
[`docs/bugs/2026-11-21-registry-and-supervisor.md`](../bugs/2026-11-21-registry-and-supervisor.md).

## What can be guaranteed and what not

**Guaranteed after arrangements: ** the main repo is protected. worktrees live outside the repo,
Silka does not work on a lost worktree and nothing is mixed without approval in the tray. The worst case is no longer
damage code, but waste time and quota with tasks that are stuck.

**Not yet guaranteed: **
1. BUG-04, several hubs at once: it is fixed in step 1.
2. BUG-05, `ECONNRESET` when launching many tasks together: it is danced with small lots (step 4).
3. agent-rack's simultaneous session stopover: is respected with small lots.
4. Today's arrangements had not run with real agents: the pilot proves it (step 3).

## Pasos

1. **Fix BUG-04: ** one hub per port, with boot lock and registered owner.
2. **Reiniciar el hub limpio** y comprobar en `<config>/hub.log` que hay uno solo.
3. **Pilot with 2 tasks girls** from point to point: setup → agent → verify → tab → tray. If anything is
   It breaks, it breaks in small.
4. **Lotes of 3 or 4 tasks at most **, never 9 at a time, with the earrings of the specs:

| Spec | Pending |
|---|---|
| `review-inbox` | FR-RV-07: tray view on TUI (`r`, `a` and `x`. `d`) |
| `merge-queue` | FR-MQ-02: manual reorder per human · FR-MQ-09: view of the tail in the TUI |
| `code-mode` | FR-CM-01: `silka_search` with the body of the interfaces · FR-CM-04/08: document `isolate`, `setup` and `setupMode` |
| `context-metrics` | FR-ME-01/02: single recorded metrics when closing tasks and mixtures |
| `hub-connection` | Hub regression tests (environment without harness variables on all roads) |

5. **Review: ** read the chips and look at only the high risk or missing. Each approved piece passes
   by the merge queue and carry your commit.

## When to stop

If the pilot finds a Silka defect (not from the agent's work), the pilot is corrected and repeated before
to move to the lots. No batch is launched while there is a flaw of the open platform.

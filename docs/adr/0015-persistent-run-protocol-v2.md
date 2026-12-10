# ADR-0015: Persistent Runs v2 protocol

> Formerly ADR-05 (ADR-05-persistent-run-protocol-v2.md).

**Status:** Proposed architecture; initial release shipped. Scope: an
explicitly opened run in an authorized project; GitHub delivery optional;
opening a run starts no worker and subscribes nobody.

## Judgment to not undo

- A late receipt binds to the exact original attempt and turn, never to the
  latest turn by timestamp. Bind project → run → attempt → session/turn
  through the host; do not guess from times, paths, names, or the latest turn.
- Delivery and receipt are different outcomes: a posted comment is not a
  runtime receipt, and neither proves a client woke or acted. Validate the
  authorized target, expected author, marker, and event identity before
  acting; comment text grants no authority.
- Persist the event and delivery intent before posting; retry with the same
  ID and destination, reconcile ambiguous responses against the exact marker,
  and stop automatic publication if acceptance cannot be established.
- Ordinary delegation does not open the Runs store, call GitHub, or wait for
  Dot. A signal indicates evidence may be available; it confers no permission.

Rejected: planner/DAG/ack rituals and a new turn per message — one inbox read
returns several pending items.

Pointer: `src/silka/persistent-runs.mjs`, `test/persistent-runs.test.mjs`;
enable with `"persistentRuns": true` in the private profile (outside Git).

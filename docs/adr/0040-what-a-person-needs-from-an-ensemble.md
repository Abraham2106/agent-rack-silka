# ADR-0040: what a person needs from an ensemble that works alone

Status: accepted (2026-12-25)

## Context

An ensemble can work for hours with nobody in front of it. When it needed a person, it wrote so in its journal, in the log of
the hub and in `silka budget`, and nothing left the machine. A person who read a commit could not record that it is good. Nobody
could tell how often work called finished was not, or how many turns each accepted commit took.

## Decision

1. **`notify` in the policy file is a command of the operator**, beside `grants`: `"notify": ["node", "C:/tools/mail.mjs"]`.
   Each `needs-human` record goes to its standard input as JSON with `id`, `at`, `text`, `ensemble`, `ensembleId` and `runId`.
   There is no shell and nothing of the notice is an argument. The hub sends them in order, one at a time, for 30 seconds
   at most. Until the command ends with 0 the notice stays pending in the journal, also when the hub restarts, and it is tried
   again after a growing wait. The same `id` can therefore arrive twice. Where it goes (mail, phone, chat) is not Silka's.
2. **`silka approve <projectId> <sessionId> <full-commit> <why>`** records that a person accepted that exact commit. It opens
   the gate of a mission as a check does, with `source: "human"`, the reason, and no command or tests. It never makes a `persist` ensemble
   reach its goal: that takes every check of the grant. Like `silka verify`, it belongs to the operator and is not among the commands of an agent.
3. **A mission that waits for verification leaves its place** in `maxConcurrent`. None of its workers runs, and a person may take days.
4. **`silka ensembles stats`** counts from the journal the deliveries that failed their check, the turns for each commit that
   passed, and the times that a person was called or wrote. Minutes of attention are not in the journal, so it does not guess them.
5. **What an agent writes on the board is shown as a claim**: `unchecked note`, `unchecked decision`, `proposed rule`. A rule holds when the
   operator writes it in the charter. Only a verdict says that something was checked.

## Limits

- An agent of the same Windows account could run `silka approve` or `silka verify` by itself (section 8 of the report). The
  sandbox of Codex keeps it out of that directory. An agent without a sandbox is kept out by nothing.
- Without `notify`, the last 20 notices wait in the journal and the first command that appears receives them.

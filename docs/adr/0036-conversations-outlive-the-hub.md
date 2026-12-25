# ADR-0036: Conversations and follow-ups outlive the hub

Status: experimental.

## Context

Four limits came from Agent Rack 0.12.1, not from Silka:

- The id that resumes a conversation lived only in memory. A restart, or the
  retention window, left every worker impossible to continue.
- A follow-up left no receipt. A hub that died right after sending one could not
  know if it ran, so a coordinator was not allowed to send any (ADR-0035).
- While a second turn ran, or when it failed, the status still showed the answer
  of the first one.
- A turn ended after 10 minutes and a finished session was forgotten after an
  hour, unless the configuration said otherwise.

## Decision

Silka changes these from outside, in the process of the hub. It edits neither
Rack nor the user's configuration file.

**Conversations.** The hub writes one small file per session under
`conversations/`, separated like launch receipts: agent, conversation id,
workspace, mode, model, time limit and turn. It holds no prompt, answer or
environment. It is written when the agent says its id and again when a turn starts
and ends, and deleted after 30 days, as Claude Code does with its transcripts.

A follow-up to a session the hub no longer holds rebuilds it from that file and
resumes the same conversation in the same copy. Today's configuration applies: a
removed agent, a folder that is no longer allowed or a stricter policy refuses it.
The status of a forgotten session stays "not found" or `interrupted`, because its
answer is gone. For a durable launch it adds `supportsFollowUp: true`.

Three things are never continued:

- A session that somebody cancelled or deleted. That was a decision. A crash or a
  normal stop of the hub is not, so those conversations stay open.
- A turn whose process is still alive after its hub died, which can happen outside
  Windows. Two processes must not share a conversation.
- A review. It runs under a stricter policy than the file could restore.

**Follow-ups.** One operation sends at most one follow-up. Its receipt is written
before the process starts, like a launch, so a repeated call returns the same turn
and is charged once. The hub checks that the worker can take a message before it
charges the turn.

**Coordinator.** `workers.canContinue` in its prompt lists its idle workers. A
request may name one of them:

```json
"workers": [{ "session": "id", "task": "what to correct", "doneWhen": "optional" }]
```

The task is then the next message of that worker. It is a request like any other:
it waits for `maxActive` and the pause, uses one turn, counts against `maxTotal`,
and its report answers it. The limits of ADR-0035 do not change.

**Defaults.** The configuration that the hub generates sets 45 minutes per turn
and 24 hours of retention when the user's file sets neither. A synchronous call
through the bridge waits as long as the hub does, up to an hour. It used to give up
after 15 minutes.

## What stays as it was

- `maxConcurrentSessions` (5) and the output limit of a session (5 MB) protect the
  memory of the computer. The user can change them.
- Rack keeps the last 512 events of a session. More would not improve an answer,
  which is always at the end, and would push it out of the part Silka reads.

## Limits

- An agent that says its id only when it ends cannot be continued if the hub dies during its first turn.
  Codex says it at the start, and so do OpenCode and Cursor through the Silka shim. Claude Code with
  `--output-format json` does not, so since 2026-12-25 the hub gives it one with `--session-id`. Checked with
  Claude Code 2.1.358: killed 9 seconds into its first turn without printing anything, it then remembered a word of
  that turn. A wrapper of `claude` still gets no argument, because it could refuse it.
- Continuing needs the CLI to still have the conversation.
- The final answer of a forgotten session is not recovered.
- A receipt comes before its process. If the hub dies between the two, that turn never
  ran: it is charged and reported as `interrupted`, and the next one has the same number.
- The receipt protects one operation. Two hubs that share a configuration directory, or
  a person who sends the same text again, can still start two turns.

## Reproduction

- `node --test --import ./test/setup-env.mjs test/rack-conversations.test.mjs` uses the
  real session manager of Rack with a small process as the agent.
- `test/ensemble-followups.test.mjs` simulates a dead hub at every step of a follow-up.
- `npm run e2e:workers` kills a real hub. Its deterministic coordinator then continues
  the worker that was lost and, later, the one whose delivery failed the check.
- Claude Code 2.1.358 resumed a conversation after a simulated restart and
  remembered a word from its first turn (24 December 2026, one manual run).

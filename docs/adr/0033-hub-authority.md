# ADR-0033: Hub admission and the ensemble command surface

Status: opt-in, local, experimental.

## Operating boundary

Use a dedicated authenticated hub and config directory. The strict hub denies
ordinary Agent Rack launch, send, review and shortcut calls for every client.
It permits dashboard discovery, status, list and log reads. Existing profiles on
other hubs retain their existing behavior. An existing runtime must be stopped
before switching modes. Do not replace a shared hub in place.

1. Register a named ensemble using ADR-0032. Record its id and projectSessionId.
2. In an operator-owned file outside the workspace, configure the grants below.
   Each grant uses that ensemble id and projectSessionId. An optional parentId
   must refer to another grant. Each parent limits every descendant. Only one
   generation of children is accepted.
3. Start the dedicated hub with SILKA_AUTHORITY_POLICY set to the absolute
   policy file path. Reuse the same SILKA_CONFIG_DIR on restart. A hub with a
   ledger refuses to start without the policy. Changes take effect at restart.
4. The hub creates authority/<ensemble-id>.key in that config directory. Copy
   the key value into ensembleCredential in a private coordinator profile, with
   persistentRuns and ensembles enabled and runCompletion.projectSessionId set
   to the grant's project. Use the existing completion target shape with repo
   and pr. Protect the profile and key using OS permissions. Never put them in
   a project, prompt, source control or worker environment. To rotate a key,
   stop the dedicated hub, remove just that key and restart, then update the
   operator profile. Preserve the ledger and launch receipts.

Example policy with placeholders:

```json
{
  "grants": [{
    "id": "<ensemble UUID>",
    "project": "<project session UUID>",
    "agent": "codex",
    "mode": "workspace-write",
    "maxTurns": 10,
    "expiresAt": "2027-01-01T00:00:00Z"
  }]
}
```

`"allowCodexCommits": true` also lets the Codex workers of that ensemble commit
(ADR-0035). It is off by default.

The hub checks the credential, project, launcher, mode, operation and prepared
worktree. A locked durable reservation precedes native dispatch. Every admitted
launch and follow-up consumes a turn immediately. Accounting spans runs and
restarts. Retrying an identical durable create uses the same receipt. Uncertain
or failed dispatch after admission retains the charge to prevent double spend.
Expiry prevents new admissions, including an operation that was reserved but
never launched. It does not terminate active processes. `silka stop
<sessionId>|--all --config <private-profile>` does: it cancels one session, or
pauses the ensemble with its descendants and cancels every running session. A
paused ensemble launches nothing. `silka resume --config <private-profile>`
undoes the pause and retries a coordinator that was blocked. The hub keeps the
pause apart from the halt of a run, which any client of the project may change:
only the grant that paused resumes, so a child stopped on its own stays stopped.
`budget` shows the state as active, paused, halted or blocked with its reason.
Both are operator commands: they cost no turn, work after expiry and are not
listed to agents. The
existing run budgets can be stricter. This ledger does not estimate money or
unreported tokens. Direct denials are recorded in authority/audit.jsonl.

Access is translated to the mode each agent understands: Claude Code takes
`plan` for read-only. An agent that cannot enforce read-only is refused before
the turn is charged. `spawn` uses the access of the grant.

The shim drops common publishing tokens, askpass and SSH agent variables from
the agents it launches. The hub, task checks and workspace recipes are the
operator's own processes and keep them.
This is stage-zero isolation. A process running as the same OS user may still
read credential files, use cached logins or edit state. Use separate accounts
and filesystem ACLs before running untrusted code. The identity an MCP client
declares is never sufficient to authorize a launch.

## Commands

Use `silka help`. For the coordinator, append `--config <private-profile>`
or set SILKA_ENSEMBLE_PROFILE. MCP uses the single tool `silka` with
`{"argv":["search","keyword"]}`. Keys identify writes within a profile.
Reuse a key only with the same arguments. Board events live on the setup run.

- `post <key> <note|question|decision|rule> <text>` records a contribution.
- `search [query]` returns titles and identifiers.
- `open <charter|eventId>` reads a record. `open evidence <sessionId>` and
  `open diff <sessionId>` return project evidence and a redacted tracked diff.
- `claim <key> <task> <minutes>` reserves a task for 1 to 1440 minutes.
- `spawn <key> <task>` requests one worker. `spawn --board new <key> <task>`
  only records a denial and a reason. It never starts a child ensemble.
- `wait <key> <condition>` records the wake condition and returns endTurn.
  Automatic wake scheduling belongs to the later coordinator phase.
- `submit <key> <full-commit>` records a verification request. Only the
  operator verifier can issue a verdict.
- `budget` shows ancestor limits, charged turns and effective availability.

The worker prefix is bounded to 768 UTF-8 bytes before task and acceptance
text. Its snapshot uses identifiers and counts, never board prose. Workers
can use read-only CLI search and open in their assigned worktree without
the coordinator profile. They can also post messages and read their inbox
(ADR-0035). They do not inherit launch authority.

Run `node scripts/e2e-ensemble.mjs` for the disposable authenticated hub,
two independent clients, one deterministic worker process, direct denial,
restart, cross-run exhaustion and eight-command CLI/MCP parity. No external
model or publishing service is required.

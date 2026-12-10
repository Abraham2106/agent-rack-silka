# TRIAGE-B-SECURITY report (branch `triage/b-security` @5026656, uncommitted)

Small reliability/security fixes only, tests first. New suite:
`test/triage-b-security.test.mjs` (22 tests). RED at base: 18 fail / 4 pass
(the 4 passes are already-correct guards: bridge TLS refusal and the three
body-cap tests). GREEN after fixes: 22/22. Full `npm test`: **766 tests,
765 pass, 1 skipped (pre-existing POSIX-symlink platform skip), 0 fail**.
`node --check` clean on every touched file. Loopback/temp dirs only; no new
dependencies; nothing committed, pushed, or merged.

## Item 1 — insecure TLS fails closed

Defect: callers could pass `tls.rejectUnauthorized=false` latently, and CLI
`--insecure` silently disabled verification for **LAN** hosts
(run-sync.mjs `resolveClientTls`).

Fix: library gate in `validateSyncBaseUrl` — `rejectUnauthorized===false`
is refused `E_POLICY` before any dial unless `SILKA_SYNC_TLS_INSECURE`
is exactly `"1"` **and** the host is loopback (non-loopback refused even
with opt-in). Opted-in connections warn once per connection via injectable
`onWarning` (default stderr); CLI pull/watch wire it to stderr. CLI
`--insecure` maps onto the same gate (flag alone is not the allowance).
Bridge (`run-connector.mjs`) unchanged: CA-env only, no insecure path added.

RED → GREEN tests: `TLS insecure: default refused in library (loopback too)
before any dial`, `…non-loopback refused even with env opt-in; env value must
be exactly "1"`, `…loopback + env opt-in succeeds and warns at least once
per connection`, `TLS insecure: CLI --insecure follows same rule…`;
`TLS bridge: MCP silka_run_sync_fetch refuses non-loopback https without
bridge CA env (today rule)` passed before and after (regression guard).

Files: `src/silka/run-sync-server.mjs`, `src/silka/run-sync.mjs`,
`src/silka/run-sync-loop.mjs` (onWarning passthrough), `src/silka/cli.mjs`
(help text).

Intended expectation changes: `test/run-sync-tls.test.mjs` — LAN
`pull --insecure` success becomes `E_POLICY` refusal with zero writes;
`test/run-sync-autosync.test.mjs` — loopback `watch --insecure` segment now
sets `SILKA_SYNC_TLS_INSECURE=1`.

## Item 2 — per-client revocable token ring

Defect: one shared `SILKA_SYNC_TOKEN` for every client, rotation only by
restart.

Fix: `createSyncServer` accepts `tokenRing` (map or per-request getter).
Backward-compat rule (stated in code): **no ring → legacy env token exactly
as today (`legacy`); ring configured → token must match a non-revoked ring
entry** (constant-time sha256-digest compare; legacy token only via a
matching entry). Getter checks run per request; a getter returning
null/throwing/malformed **fails closed** (401s, never legacy fallback).
Library helpers `hashTokenForRing` / `loadTokenRingFile` (closed validation:
duplicate clientId, bad hash format, unknown fields, non-JSON all refused;
ring files carry hashes only). File format chosen: JSON **array** of
`{clientId, tokenHash, revoked}` so duplicates are detectable. CLI
`serve --token-ring <file>`: validated at startup; per request one `stat`
(small operator file) and re-read/re-validate only on mtime/size change;
reload failure fails closed. With a ring, the env token is optional.

RED → GREEN tests: `token ring: hashTokenForRing + loadTokenRingFile closed
validation…`, `…two clients authenticate distinctly; revoked client 401s…`,
`…legacy token accepted only with matching ring entry; legacy-only mode
unchanged`, `token ring CLI: serve --token-ring file (mtime re-read)…`.

Files: `src/silka/run-sync-server.mjs`, `src/silka/run-sync.mjs`.

Residual: ring-file distribution stays operator-copied (hashes only, but
each client still needs its raw token delivered out of band).

## Item 3 — failed-authentication rate limiting

Defect: unlimited online token guessing against authenticated routes.

Fix: exported `createAuthRateLimiter` (injectable clock), wired into every
authenticated route keyed by client IP. Stated semantics: failures count in
a fixed window; at `maxFailures` (default 5/60s) the IP locks for
`max(lockoutMs, baseBackoffMs·2^(cycle-1))` capped at `maxBackoffMs`
(defaults 60s floor / 1s base / 30s cap), doubling per consecutive cycle;
**during lockout every attempt from that IP gets 429 + Retry-After,
including a correct token**; the triggering failure itself is a 401;
attempts during lockout do not extend it; success outside lockout resets
counter and cycle; windows expire lazily. `authRateLimit:false` disables.

RED → GREEN tests: `rate limiter unit: lockout engages, correct token
refused during lockout, recovery after clock, success resets, backoff
doubles, distinct IPs isolated`, `rate limiter HTTP: brute force engages
429 + Retry-After…`.

Files: `src/silka/run-sync-server.mjs` only.

Residual: per-process memory only — a restart clears counters, and limits
are per server process, not shared across processes.

SECFIX-B postscript (F2/F3, supersedes the defaults sentence above): the
original defaults (60s floor over a 30s cap) made the documented floor and
per-cycle doubling dead — the effective lockout was always 30s. The shipped
defaults are now coherent: `lockoutMs` 30000 (floor) = `maxBackoffMs` 30000
(cap), `lockoutMs > maxBackoffMs` refuses `E_INPUT`, so every lockout lasts
exactly 30000 ms as before (posture unchanged); doubling across cycles is
observable only when an operator sets `lockoutMs` below `maxBackoffMs`.
Tracked IPs are also capped (`maxTrackedIps`): expired entries evict first,
then oldest unlocked; locked entries are never evicted early.

SECFIX-B hang postscript (verification incident, 2026-12-10 local): the
first targeted batch (triage + run-sync family files in one `node --test`
invocation, started 16:07:20, parent PID 42100) wedged on the
`run-sync-autosync.test.mjs` worker (PID 28152, started 16:07:21,
`--test-timeout=0` so no watchdog fires) and its T1 grandchild
`autosync-tls-child.mjs` (PID 30996, serving store A on 127.0.0.1:52843).
Evidence before any termination (16:44-16:45): worker CPU frozen at
4.296875 s across sample pairs (integrator measured 4.22 s flat earlier),
zero TCP sockets on the worker, child in Listen with zero connections,
store files frozen (node-b `runs.json` 16:07:26, node-a 16:07:57), temp
root already partially cleaned. After command-line re-verification the
worker and grandchild were terminated (~16:47, never the hub PID) and the
batch parent drained: 76 tests, 75 pass, 1 fail — T1's body had completed
(3957 ms) and failed only in its `t.after` temp-cleanup hook
(`ENOTEMPTY` from a single-attempt `rmSync` racing the still-live child).
Root cause: NOT the SECFIX F1/F6 TLS changes. Isolated reruns of
`run-sync-autosync.test.mjs` pass 8/8 both with SECFIX applied (15.8 s, T1
1.5 s through the new single-snapshot TLS binding) and on pristine
65987d5 (7.7 s); the batch wedge was a post-T1 parked await (exact await
unproven — no inspector listener was actually bound; CPU, sockets and
timers all idle) exposed by four concurrent suites contending on one
machine with no test timeout armed. A later full `npm test` completed
cleanly (868 tests, 867 pass, 0 fail, 1 skip), autosync included.

## Item 4 — oversized bodies

Defect: none found. Verified by test at base (green before any fix):
`readJsonBody` counts **actual** streamed bytes (not the `Content-Length`
header), so declared-over-cap and chunked/under-declared bodies both refuse
`413 E_TOO_LARGE` on export/import/failover before any handler runs, with a
bounded drain ceiling past the cap.

Tests (green at base, still green): `oversized bodies: over-cap
Content-Length 413 typed on every mutating route, nothing imported, server
healthy after`, `…chunked under-declared body over cap also 413…`,
`…DEFAULT_MAX_BODY_BYTES cap enforced on import route`.

Files changed: none (tests only).

Residual: unauthenticated/unknown-route bodies are drained and discarded
without buffering after the response is sent; the byte ceiling applies to
authenticated route bodies, which is where anything can reach the store.

## Item 5a — manager store normalization

Defect: `src/silka/tasks/manager.mjs` (base lines 494 and 549, the
no-op-write guards in `setSessionAlive`/`schedule`) skip persisting when
the in-memory view is unchanged, so `readTaskStore`'s normalization of a
legacy/hand-edited `tasks.json` (string `version`/`maxConcurrentTasks`,
missing `plans`) is never written back by those hot paths.

Fix: both guards also write when on-disk bytes differ from the canonical
serialization (`storeFileNeedsNormalization`); canonical stores stay
write-free (perf behavior preserved). Test fixture in
`test/supervisor-stable-tick.test.mjs` canonicalized (key order + `plans`);
no assertion values changed.

RED → GREEN test: `manager normalization: no-op setSessionAlive and
schedule persist canonical tasks.json form`.

Files: `src/silka/tasks/manager.mjs`, `test/supervisor-stable-tick.test.mjs`.

Residual: one normalization write per legacy file, then write-free.

## Item 5b — NUL handling

Defects: `src/silka/tasks/setup.mjs:125` embedded two **raw NUL bytes** in
the source (binary to git/tools) as `lockfileHash` field separators;
`src/silka/tasks/verify.mjs:72` funnel forwarded commands unchecked, so a
NUL/non-string command crashed with a raw `ERR_INVALID_ARG_VALUE`
TypeError from `spawnSync`.

Fixes (choice per site): setup — replace raw bytes with `\0` escapes
(runtime-identical hash input, proven by the test; the NUL is an intended
hash separator, not user data). Verify — **reject** typed
`E_TASK_INVALID` before spawn (a shell command string must never contain
NUL; stripping would silently change the declared command).

RED → GREEN tests: `NUL handling: tasks/setup.mjs source has no raw NUL
bytes and lockfileHash still separates contents`, `NUL handling: verify
rejects NUL/non-string commands typed before spawn`.

Files: `src/silka/tasks/setup.mjs`, `src/silka/tasks/verify.mjs`.

## Item 5c — prompt/body text off argv

Defects: `githubCompletionPublisher.publish` passed the comment body as
`-f body=<text>` argv; the agent shim spawned codex/opencode with the full
prompt in argv — visible to any local process via the process list.

Fixes: gh — body goes to a `0600` temp file read via `-F body=@file`
(removed after publish). Shim codex — prompt on stdin with `-` in the
prompt slot (`codex exec --help`: "If `-` is used, instructions are read
from stdin"; same for `exec resume`). Shim opencode — prompt on stdin, no
message positional (pattern already used by `evals/lib/opencode.mjs`;
`opencode run --help` shows the optional `message` positional).

RED → GREEN tests: `argv hygiene: gh publish body travels in a temp file
(-F body=@file), never in argv; temp file removed`, `argv hygiene: shim
codex prompt travels on stdin…`, `argv hygiene: shim opencode prompt
travels on stdin, not argv`.

Files: `src/silka/project-completion.mjs`, `shims/agent-shim.mjs`.
Intended expectation changes (fake-exec argv shapes): 
`test/project-completion.test.mjs`, `test/run-fault-injection.test.mjs`
(`ghStub`), `test/connectors.test.mjs` (registry fake exec) — all now read
the `@file` body like real `gh`.

**Residual (exactly one argv-only site, proven): shim cursor.** Captured
`cursor-agent --help` (2026-12-10) shows `Usage: agent [options]
[command] [prompt...]` and "prompt — Initial prompt for the agent", with
no stdin or prompt-file option anywhere in the help. The cursor prompt
therefore stays in argv (documented in code + characterization test
`argv hygiene residual: shim cursor prompt stays argv…`, green before and
after) until Cursor ships such an option. Note the shim's own inbound
interface (agent-rack → shim prompt argv) is agent-rack's, out of this
repo's control; all outbound spawns we own are fixed.

## Item 5d — English hub banner

Defect: `src/silka/hub.mjs` printed the Spanish `Arrancando hub…` banner.

Fix: display text now `Starting hub at http://127.0.0.1:<port>/sse`
(stored/URL values unchanged).

RED → GREEN test: `display text: the Spanish hub banner literal does not
appear under src/` (narrow scan for that literal under `src/`).

Files: `src/silka/hub.mjs`.

## Verification

- RED first: `test/triage-b-security.test.mjs` at base — 22 tests,
  18 fail / 4 pass (bridge refusal + 3 body-cap tests already correct).
- GREEN: same file 22/22.
- Targeted suites: run-sync, run-sync-network, run-sync-tls,
  run-sync-autosync, run-sync-autosync-net, shim, project-completion,
  supervisor-stable-tick, repo-hygiene — 63 pass; tasks batch
  (tasks/task-queue/task-ids/worktree-setup/worktree-guard/jobs/
  integration-waves(-spec)/isolated-tasks-spec/start-claim) — 53 pass,
  1 pre-existing platform skip; connectors + run-fault-injection — 19 pass.
- Full `npm test`: **766 tests, 765 pass, 1 skipped, 0 fail**, exit 0.
- `node --check` clean on all touched `.mjs` files.

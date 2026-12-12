# Silka — postponed beyond the beta

These items are **not part of the beta promise**. Each entry says what it is, why it is postponed,
what exists in the tree today, and where to start in the code. Existing code stays where it is,
behind its default-off flag or injected interface; nothing listed here is enabled by a fresh
install. Status vocabulary matches `docs/reports/mission-persistent-agents.md`.

Default-off run flags live in `src/silka/feature-flags.mjs` (`SILKA_RUN_SYNC`, `SILKA_RUN_AUTOSYNC`,
`SILKA_RUN_A2A`, `SILKA_RUN_MEMORY`, `SILKA_RUN_SELFEDIT`, `SILKA_RUN_SNAPSHOTS`,
`SILKA_RUN_SCHEDULER`, `SILKA_RUN_VARIANTS`, `SILKA_RUN_BUDGETS`); unset or any value other than `1`/`true` means off.

## 1. CRDT / multi-writer runs (§7.1 + §7.13)

- **What:** several nodes writing the same run concurrently with conflict-free merge.
- **Why postponed:** the beta guarantees (at-most-one effect per checkpoint, no false completion)
  are proven for a single writer; a merge model would need its own invariants and fault suite.
- **Today:** single-writer epoch CAS with explicit takeover/failover; packet export/import over
  authenticated HTTP (loopback plaintext, TLS otherwise), behind `SILKA_RUN_SYNC` / `SILKA_RUN_AUTOSYNC`.
- **Entry point:** `src/silka/runs/writer-lineage.mjs` (`assertWriter`, `seedWriter`),
  `src/silka/run-sync.mjs` (`exportRun`, `importRun`, `failoverRun`).

## 2. Automatic placement and remote wake (§7.13)

- **What:** choosing which node runs a mission, and waking a node when a remote peer changes a run.
- **Why postponed:** needs a membership/health model the beta does not have.
- **Today:** the autosync loop pulls/pushes on an interval with backoff; remote-only changes
  surface at the next local wake or fallback tick.
- **Entry point:** `src/silka/run-sync-loop.mjs` (`createRunSyncLoop`, topology note).

## 3. Live-streaming trace viewer (§7.2)

- **What:** a viewer that updates while a run executes.
- **Why postponed:** the static viewer covers post-hoc diagnosis; streaming adds a server surface.
- **Today:** structured telemetry per run step and a self-contained static HTML trace viewer.
- **Entry point:** `src/silka/trace.mjs` (`assembleTraces`, `traceToHtml`), `src/silka/telemetry.mjs`.

## 4. In-place edit before re-run in time-travel (§7.4)

- **What:** editing state or a prompt at a past event and re-running from there.
- **Why postponed:** editing history breaks the journal's hash chain guarantees unless modelled as a fork.
- **Today:** snapshot, fork, replay and diff over the journal, behind `SILKA_RUN_SNAPSHOTS`.
- **Entry point:** `src/silka/run-snapshots.mjs` (`forkRun`, `replayRun`, `diffRunStates`).

## 5. Inbound webhook HTTP listener (§7.8)

- **What:** a generic HTTP route that turns external webhooks into run triggers.
- **Why postponed:** an internet-facing listener needs auth, rate limiting and abuse review.
- **Today:** cron, file-change and message triggers in the scheduler (`SILKA_RUN_SCHEDULER`);
  the sync server only routes sync endpoints (`/runs/:id/packet`, `/runs/import`,
  `/runs/:id/failover`, `/healthz`).
- **Entry point:** `src/silka/mission-scheduler.mjs`, `src/silka/run-sync-server.mjs` (`createSyncServer`).

## 6. Email and calendar connectors (§7.9)

- **What:** connectors that deliver to email or read/write calendars.
- **Why postponed:** provider auth and delivery guarantees are out of beta scope.
- **Today:** none. The registry ships `github`, `webhook`, `chat`, `voice`.
- **Entry point:** `src/silka/connectors.mjs` (`BUILTIN_CONNECTOR_IDS`, `createConnectorRegistry`).

## 7. Real chat/voice clients and hands-free voice UI (§7.9, §7.12)

- **What:** bundled provider HTTP clients and speech engines, plus a hands-free voice front end.
- **Why postponed:** each provider is its own integration; the beta keeps transport plumbing only.
- **Today:** `chat` and `voice` connectors work only with an operator-injected `send` /
  `transcribe` function; without one they are inert.
- **Entry point:** `src/silka/connectors.mjs` (`createVoiceTranscriber`, `voiceUtteranceForSignal`,
  `validateChatChannelId`).

## 8. Hosted template registry and signed tarballs (§7.15)

- **What:** a remote registry and signed release tarballs.
- **Why postponed:** hosting and key distribution are operational work, not code in this repo.
- **Today:** local hash-verified registry with Ed25519-signed manifests (`silka template …`).
- **Entry point:** `src/silka/templates.mjs` (`publishTemplate`, `installTemplate`),
  `src/silka/release-signing.mjs`.

## 9. MicroVM / container / WASM sandbox (§7.10)

- **What:** an isolation boundary stronger than a git worktree.
- **Why postponed:** platform-specific and large; the beta claims only the worktree floor.
- **Today:** policy gate, one-time approvals and audit telemetry; isolation is worktree plus
  the verified plan launcher. No sandbox is claimed.
- **Entry point:** `src/silka/safety-policy.mjs` (`evaluateSafetyPolicy`), `src/silka/containment.mjs`.

## 10. Exercised real LLM judge (§7.3)

- **What:** running eval rubrics through a real model judge with credentials, in CI or on demand.
- **Why postponed:** needs credentials and budget; CI smoke stays deterministic by design.
- **Today:** the real judge is wired and composes deterministic-first; tests use a fake executor
  only; it has never been run with real credentials in this repo.
- **Entry point:** `evals/lib/judge-real.mjs`, `.github/workflows/evals-judge.yml`.

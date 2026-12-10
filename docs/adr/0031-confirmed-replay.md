# ADR-0031: Read delivered notifications without acquiring a writer lock

> Formerly ADR-21 (ADR-21-confirmed-replay.md).

Only a validated, terminal sent receipt can be returned from the fresh,
unlocked read — it is immutable and written by atomic rename. Check
destination and exact binding, positive comment ID, and expected message
event ID; missing, pending, malformed, or misbound state takes the existing
locked path (which also rejects the wrong message ID). No cache, no new
delivery retry, no network use during confirmed replay. (Measured at the
time: several-fold faster replay with zero lock creations.)

Pointer: `test/project-completion.test.mjs`, `test/run-followup.test.mjs`,
`test/persistent-runs.test.mjs`.

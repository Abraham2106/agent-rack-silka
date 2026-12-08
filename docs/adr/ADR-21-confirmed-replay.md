# ADR-21: Read delivered notifications without acquiring a writer lock

Only a validated, terminal sent receipt can be returned from the fresh,
unlocked read. It is immutable and written by atomic rename. Check the
destination and exact binding, the positive comment ID, and the expected
message event ID. Missing, pending, malformed, or misbound state takes the
existing locked path. No cache, no new delivery retry, and no network use
during a confirmed replay. The locked path rejects the wrong message ID too.

Run project-completion, run-followup and Persistent Runs tests, including
negative state and concurrent publication cases. The Linux fixture alternated
six blocks of 5,000 confirmed completion/message replay pairs per arm:
median 153.26 to 39.09 ms (3.92x). It used real files and no GitHub or model.

Windows confirmation against the same durable writer: six alternating
blocks of 100 pairs after warmup; median 311.72 to 34.88 ms (8.94x).
Lock creations including warmup: 1,400 to zero. No file or network stubs.

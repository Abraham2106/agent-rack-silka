# ATAM: risk themes and tradeoffs

Residue of the full ATAM analysis (business drivers, approaches AA-1…AA-8,
utility tree, and scenario analysis QS-1…QS-14 were removed in the historical
prune; git history and `archive/historical/architecture/traceability.md`
retain them). Kept here: what must not be forgotten.

## Risk themes

1. **Concurrency on shared files** (R-03 double/broken merge via log race,
   R-04 wrong-process interruption, R-06 file-less windows on Windows) is the
   base of F2–F4 — therefore H1 went first: fencing token, orders keyed by
   turn id, rename-with-replacement (see [concurrency.md](concurrency.md),
   ADR-0006, ADR-0007).
2. **Running unreliable code** (R-02 sandbox escape, R-05 prompt injection):
   safety depends on layers — denial list, negative tests, bridge policy per
   call, risk computed from the real diff, human approval at high risk. No
   single layer suffices; keep `SandboxRunner` replaceable (ADR-0004,
   [security.md](security.md)).
3. **Claiming savings without measurement** (R-01): token savings that lower
   quality or add turns are a failure, not a win. No optimization is delivered
   without the baseline (ADR-0002, ADR-0010; FR-ME-04).
4. Leftover risks: R-07 fragile CLI adapters (`SessionPort`, future ACP —
   ADR-0008), R-08 disk per worktree (cap/cleanup), R-09 shared ports/stores
   not isolated by worktrees (per-task ports; containers stay future).

Non-risks kept: queue delivery is idempotent by `turnCount`; no push or
history rewrite; omitted material stays available by reference; the core adds
no dependencies (ADR-0009).

## Tradeoff points

| ID | Tradeoff | Decision taken |
|---|---|---|
| T-1 | Minimum context vs recovery turns (too small inflates total tokens) | Minimum and stable, with pointers; validated against the baseline |
| T-2 | Strong isolation vs zero dependencies | Node `--permission` now; replaceable (ADR-0004, ADR-0009) |
| T-3 | Merge performance vs correctness | Sequential re-verify; speculation only if measured as bottleneck |
| T-4 | Manager autonomy vs security | Human required at high risk; risk from the real diff |
| T-5 | Cursor productivity on Windows vs sandbox | `--force` risk accepted and documented (TH-15) |

# Architecture index

One line per ADR in `docs/adr/`: the decision, then the one unusual thing not
to undo. Read the ADR file only when changing that area.

0001: Record decisions as immutable ADRs — a changed decision gets a new ADR superseding the old, never an in-place rewrite.
0002: Save tokens only by architecture, never by cutting — detail stays by reference; revert optimizations that drop quality.
0003: Code Mode (`silka_search`/`silka_execute`) over a typed API — legacy MCP tools stay; the API is a versioned contract.
0004: Sandbox is a Node `--permission` child plus a denial list — the bridge re-validates every IPC call; never trust the sandbox.
0005: One worktree and branch per task, outside the repo — a lost worktree must never fall back to the main checkout.
0006: Single-writer merge queue re-verifies before merging — approval only enqueues; a fencing token guards the owner.
0007: File-backed JSON/JSONL state, no database — unlocked reads must tolerate files absent mid-rename (former "pending corrections" status resolved; H1 landed).
0008: Keep agent-rack transport, defer ACP — build on session interfaces so migration is a replacement, not surgery.
0009: Dependencies only if optional, permissively licensed, pinned, and measured — (list stale; see code: `package.json`, Zod exception in 0023).
0010: Measure tokens and quality per task with a declared source — missing data is `null`/"sin dato", never silently estimated.
0011: Worker autonomy inside an authorized worktree — a worktree is not a sandbox; no fallback, widening, or publishing.
0012: Separate reported, observed, and verified evidence — `completed` is not a pass; a changed artifact reverts to `not_verified`.
0013: Reconnect by known project ID; journal native worker mapping — a project ID is a locator, not permission; OpenCode worker stays fail-closed.
0014: Optional completion observer posts an opaque marker — persist intent before posting; never blindly repost an ambiguous delivery.
0015: Persistent Runs receipts bind the exact attempt and turn — delivery is not receipt, and neither proves a wake.
0016: Observe an existing OpenCode session by exact user message — idle, self-reports, and its database never prove completion.
0017: Recover follow-up by idempotency key without relaunching — no second prompt copy, broker, or polling; queued deliveries never redirect.
0018: Dot pilot: one brief, one real worker, Dot integrates — a question is not authorization; a receipt is not product verification.
0019: Measure the Rack load boundary before moving modules — baseline guard (R01; real boundary enforced in 0020).
0020: Runs loads only when `persistentRuns: true` — absent/false/wrong-typed grants nothing; legacy `watch-completion` stays.
0021: Separate optional learning from explicit project memory data — decisions and notes survive opt-out; one ledger, one lock.
0022: `automaticMemory: false` in `silka.json` opts out of learning — default preserves shipped behavior; a preference, not access control.
0023: Declare Zod directly and delete unused barrels — context assembly later deleted as caller-free in triage C; `ref-store`/`paths` remain for `silka.get` in Code Mode.
0024: Session-capacity policy extracted to one internal module — process-wide state, same deadline/warn-once; manager keeps start timing.
0025: One durable receipt writer (0600, fsync, rename) — never share the older non-atomic fallback writer.
0026: Setup and verification share one command-evidence loop — wrappers, logs, and receipt fields stay unchanged.
0027: Runtime-only observation of terminal turns — the observer skips Git/verification; public status still computes them.
0028: Git worktree identity read in one process — detached or mismatched HEAD fails closed.
0029: Close bridge and hub link on stdin EOF — Rack and its sessions stay alive.
0030: A stable supervisor tick writes nothing — persist only real changes, under the lock.
0031: Confirmed replay reads unlocked only for validated sent receipts — anything else takes the locked path.

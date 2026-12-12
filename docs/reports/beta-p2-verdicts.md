# Beta P2 — verdicts for the five §7 features marked FULL without evidence

Date: 2026-12-10. Machine: win32, Node v24.22.3 (`evals/beta/p2-evidence.result.json`, produced by
`node evals/beta/p2-evidence.mjs`). The script drives `createRunTools` — the exact tool/action set the MCP
bridge exposes — with the feature flags on, in a temp config dir, with a fake project/hub (no network, no
live hub, no real worker). Timings are single-run, single-machine wall times, not benchmarks.
Rule (same as `triage-branch-a.md`): no number and no test of the *value* ⇒ UNPROVEN. Cost numbers below
prove the mechanism works and is cheap; none of them proves the feature improves outcomes.

| § | Feature | Production-path result (measured) | Verdict |
|---|---|---|---|
| 7.5 | Self-edit | `silka_run_self_edit_propose` → `proposed`; edit of an eval-gate target refused `E_POLICY`; `silka_run_self_edit_apply` → `E_CONFLICT "Only an accepted proposal can be applied."` The bridge exposes propose/list/apply/rollback but not `evaluateSelfEdit` and injects no `runSelfEvals` (`run-connector.mjs`), so a proposal can never become `accepted` through MCP: the feature cannot complete end-to-end in production. | **FLAG-OFF experimental, UNPROVEN.** Propose deletion to the user (decision pending): dead end in production wiring. |
| 7.6 | Swarms / best-of-N | `silka_run_spawn_variants` count=3 → 3 variants, `alreadySpawned:false`; identical replay → `alreadySpawned:true` (idempotent). Variant sessions were not launched and win-rate/cost vs single-shot was not measured. | **FLAG-OFF experimental (new `SILKA_RUN_VARIANTS`), UNPROVEN value.** |
| 7.7 | Shared run memory | 50 facts written through `silka_run_memory_write`: 906–1003 ms total over two runs (≈18–20 ms/fact); `silka_run_memory_search` 27–33 ms, 10 hits, 0 dangling; `silka_run_summarize_run` 26–39 ms, summary 423 B (cap 1024 B). Whether the handoff improves a worker's outcome is unmeasured. | **FLAG-OFF experimental (already flagged), UNPROVEN value.** |
| 7.11 | Budgets / routing / cache | `silka_run_set_budget` maxTurns=2 → state `within`, tokens `unmeasurable` (never 0); cache: first lookup miss, store after a successful receipt → `cached:true`, second lookup hit (11 ms), near-duplicate task text is a miss (exact-hash only). Spend saved by the cache/routing is unmeasured (needs real worker tokens). | **FLAG-OFF experimental (new `SILKA_RUN_BUDGETS`), UNPROVEN value.** The store still enforces a budget a run already carries; only the MCP tools are gated. |
| 7.14 | A2A | `silka_a2a_send` 15.7 ms; re-sending the same envelope id returns the same `messageId` (idempotent); `silka_a2a_inbox` returns it (2.4 ms). Negotiation accept→delegate is library-only and no two-agent run was executed. | **FLAG-OFF experimental (already flagged), UNPROVEN value.** |

Also confirmed through the same observe path (§6.4): the minted receipt carries
`hub: { version: "0.1.0", revision: "<40-hex git HEAD>" }`.

None reached KEEP: each is functional at the mechanism level, none has a measured outcome benefit.
That is a valid beta result; the README lists them as experimental and flag-gated.

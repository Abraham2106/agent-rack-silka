# Triage: TypeScript + ESLint adoption and import boundaries

Date: 2026-12-10. Work package `TYPES-LINT-CONTINUATION`, branch
`chore/types-lint-boundaries` at `1a6f9f9`, worktree
`C:\Users\solan\AppData\Local\silka\wt\agent-rack-ab4a0bc3\types-lint`.
All changes are deliberately left uncommitted; nothing was pushed, merged or PR'd,
`main` was not touched, no live service or real `~/.config/silka` was used, and all
measurement scripts ran from `%TEMP%`.

## 1. Continuation inventory (state found on arrival)

`git status --short` showed 20 dirty entries: 16 modified tracked files plus 4 new
files. `git diff --stat` showed 16 files, 1315 insertions, 66 deletions (1283 of
the insertions are `package-lock.json`). Full inventory and classification:

| Entry | State found | Classification / decision |
| --- | --- | --- |
| `package.json` | M: `lint`/`typecheck` scripts; devDeps `@types/node 24.19.5`, `eslint 10.16.0`, `typescript 7.0.2` | Coherent, kept. Exact pins, dev-only, ADR-0009 shape. |
| `package-lock.json` | M (+1283): lockfileVersion 3, devDependency resolution for the three pins | Kept; `npm ci`-consistent entries verified at `node_modules/*/package.json`. |
| `tsconfig.json` (new) | Whole tree in program, `checkJs:false`, per-file `// @ts-check` opt-in, permissive starter settings | Kept; two stale measurement comments corrected to the re-measured numbers in §3. |
| `tsconfig.audit.json` (new) | Same program with `checkJs:true` for full-tree burn-down measurement | Kept; used for the headline count below. |
| `eslint.config.mjs` (new) | Flat config: warning block for `src/`, `shims/`, `scripts/`; error block for the starter set; one `no-restricted-imports` boundary rule | Kept; one stale reference to a non-existent `tsconfig.scoped.json` corrected to `tsconfig.json`. |
| `.github/workflows/linux-portability.yml` | M (+8): `npm run typecheck`, `npm run lint` after `npm ci` | Kept; both steps are at the enforced, zero-problem scope (§5), run locally in seconds. |
| `src/silka/runs/{approvals,holder-identity,memory-text,run-primitives,run-store,scheduler-helpers,spend-marking,sync-validation,writer-lineage}.mjs` | M: `// @ts-check` headers plus narrow JSDoc/`any` casts and two dead-code/JSDoc cleanups | Kept; zero behavior change, all in the enforced starter set. |
| `shims/agent-shim.mjs` | M: `// @ts-check`, loose `turnLog` type, JSDoc for `cursorLaunchArgs` options, one cast | Kept; in enforced starter set. |
| `src/silka/bridge.mjs` | M: `// @ts-check`, loose cast for out-of-scope `hub-link` inference, JSDoc for `waitForSessionTerminal` options, minor casts | Kept; in enforced starter set. |
| `src/silka/release-signing.mjs`, `src/silka/templates.mjs`, `src/silka/canonical-json.mjs` (new) | M/new: `canonicalJson` extracted to a leaf module, re-exported by `templates.mjs`; signing imports the leaf; boundary rule added | Kept; this is the one cycle actually broken (SCC-4), verified broken by the independent graph script. |
| `docs/reports/triage-types-lint.md` | **Missing** — predecessor died before drafting it | Created by this session (this file). |

No predecessor work was discarded. The only edits made on top of it were two
comment corrections (stale numbers/config name) and this report.

## 2. Adopted tooling

| Package | Version | Kind | Notes |
| --- | --- | --- | --- |
| `typescript` | `7.0.2` | pinned devDependency | `npx tsc --version` → `Version 7.0.2`. |
| `eslint` | `10.16.0` | pinned devDependency | Flat config, core rules only; no plugins installed. |
| `@types/node` | `24.19.5` | pinned devDependency | Node 24 runtime (`node v24.22.3`). |
| `@fission-ai/openspec` | `^2.1.1` | pre-existing devDependency | Unchanged. |

ADR-0009 constraints honored: dev-only, permissive starter settings, exact pins,
measured numbers, and no devDependency in the shipped pack. `npm run pack:check`
→ `pack:check OK — 203 files, two packs byte-identical by (name, sha256)` and a
fresh-dir install ran `node src/silka/cli.mjs --help` (exit 0).

## 3. Audit numbers (all re-measured in this session)

### 3.1 TypeScript, full tree (`checkJs:true`)

Command: `npx tsc -p tsconfig.audit.json --pretty false` (wall **2.96 s**), output
`%TEMP%\silka-tsc-audit.txt`. Headline: **536 errors** (exit 1), distribution
**452 `src/` + 74 `scripts/` + 10 `evals/` (transitively imported) + 0 `shims/`**.

Top codes:

| Code | Count |
| --- | ---: |
| TS2339 (property does not exist) | 389 |
| TS2353 (unknown object property) | 77 |
| TS2554 (wrong argument count) | 24 |
| TS2741 / TS2739 / TS2322 / TS2345 (assignment/shape) | 12 / 7 / 6 / 5 |
| TS2810 (missing `super` in derived constructor) | 9 |
| TS2559 / TS2304 / TS2740 / TS8024 / TS2769 | 3 / 1 / 1 / 1 / 1 |

Top directories (errors): `src/silka/tasks` 70, `src/silka/connectors.mjs` 31,
`src/silka/a2a-protocol.mjs` 31, `src/silka/codemode` 28,
`src/silka/run-sync-loop.mjs` 24, `src/silka/rack-view.mjs` 24,
`scripts/hub-ready.mjs` 23, `src/silka/run-followup.mjs` 22,
`src/silka/mission-supervisor.mjs` 21, `scripts/e2e-delegation.mjs` 21.

Re-measured control: `npx tsc -p tsconfig.audit.json --pretty false --strict`
→ **1056 errors total, 911 in `src/`** (dominant codes TS2339 609, TS2322 105,
TS18047 78, TS2353 73). This is why the starter default stays
`strict:false`/`noImplicitAny:false`.

Why per-file opt-in instead of a scoped `checkJs:true` project: a probe config
(`%TEMP%\silka-scoped-probe.json`, same compiler options, `include` limited to the
starter set) produced **363 errors, all outside the starter files** (353 `src/`, 10
`evals/`, 0 in `runs/**` / `agent-shim.mjs` / `bridge.mjs`). `tsc` follows the
transitive import closure, so a `checkJs:true` project cannot be scoped to a
file list; `// @ts-check` is the only mechanism that keeps the gate at zero.

### 3.2 ESLint, full tree (advisory)

Command: `npx eslint src shims scripts eslint.config.mjs -f json` (wall **5.60 s**),
output `%TEMP%\silka-eslint-full.json`: **22 problems, 0 errors, 22 warnings,
19 files**.

| Rule | Count |
| --- | ---: |
| `no-unused-vars` | 20 |
| `no-undef` | 1 |
| `no-constant-condition` | 1 |

The scoped error block contributes zero problems, so the 22 above are advisory
debt in the base warning block only. Core-only rules deliberately exclude
`no-control-regex` (26 tree-wide hits are intentional `\x00-\x1f` sanitizers) and
`no-await-in-loop`; `reportUnusedDisableDirectives` is off to avoid 11 stale
directive reports.

### 3.3 Import graph and cycles

Independent temp script `%TEMP%\silka-import-graph.mjs` (Tarjan SCC + elementary
cycle enumeration over 208 `.mjs` files in `src/`, `shims/`, `scripts/`; regex
includes static `import`/`export ... from` and dynamic `import()`):

- `MODE=all`: **640 edges, 3 cyclic SCCs, 66 elementary cycles**.
- `MODE=static` (without dynamic `import()`): 576 edges, 2 cyclic SCCs, 59
  elementary cycles — the difference is dynamic-import edges, which are real
  runtime imports, so **66** is the reported headline.
- Before this wave's cycle break the same method yields 4 SCCs / 67 cycles;
  this wave broke SCC-4, leaving 66.

Remaining SCCs (burn-down order, smallest first):

1. **SCC-2, run-sync trio — 3 cycles**: `run-sync.mjs`, `run-sync-server.mjs`,
   `run-sync-loop.mjs`. Cycles: loop↔sync, server↔sync, loop→server→sync→loop.
2. **SCC-3, delegation/persistent — 5 cycles**: `a2a-protocol.mjs`,
   `delegation-bridge.mjs`, `persistent-runs.mjs`, `run-connector.mjs`,
   `runs/spend-marking.mjs`, `safety-policy.mjs`. Includes the 2-node
   `delegation-bridge ↔ safety-policy` cycle (also visible in static mode) and
   four longer cycles.
3. **SCC-1, hub/tasks/merge/integration — 58 cycles**: 15 files — `hub.mjs`,
   `merge/{owner,queue,recover,runner,supervisor}.mjs`,
   `integration/{runner,verify}.mjs`, and
   `tasks/{accept,jobs,manager,setup,supervisor,verify,workspace}.mjs`.

**Broken this wave (SCC-4):** `release-signing.mjs ↔ templates.mjs`. `canonicalJson`
now lives in the leaf `src/silka/canonical-json.mjs`; `templates.mjs` re-exports
it for existing callers/tests; `release-signing.mjs` imports the leaf and an
active `no-restricted-imports` rule forbids it from importing `templates.mjs`
again. The graph script no longer reports this SCC.

Note on predecessor numbers: their draft comments recorded SCC-1 as 57 cycles
and "929 strict src / 472 permissive src" errors. The independent re-measurement
gives 58 for SCC-1 (58 + 5 + 3 = 66, which matches their own 66 total), 911 strict
`src/` errors and 452 permissive `src/` errors; the comments were corrected to
the measured values.

## 4. Enforced scope and zero-error proof

`npm run lint` script:
`eslint src/silka/runs shims/agent-shim.mjs src/silka/bridge.mjs src/silka/release-signing.mjs eslint.config.mjs`

`npm run typecheck` script: `tsc -p tsconfig.json` (whole program included, only
`// @ts-check` files checked: `src/silka/runs/**/*.mjs`, `shims/agent-shim.mjs`,
`src/silka/bridge.mjs`).

Proof commands and results on the delivered tree:

```
$ npm run typecheck
> tsc -p tsconfig.json
TYPECHECK_EXIT=0

$ npm run lint
> eslint src/silka/runs shims/agent-shim.mjs src/silka/bridge.mjs src/silka/release-signing.mjs eslint.config.mjs
LINT_EXIT=0
```

Both are sub-10-second runs on this machine, so the two added CI steps in
`.github/workflows/linux-portability.yml` run immediately after `npm ci` and
before `spec:validate`/`setup:native`/`npm test`. Their exact scope is the
starter set above plus the `release-signing.mjs → templates.mjs` boundary rule;
the full-tree advisory counts are intentionally **not** CI gates.

## 5. Domain-folder proposal for the 69 flat `src/silka/*.mjs` files

Proposal only — **no files were moved**. Folder targets were derived from the
import neighborhoods measured with `%TEMP%\silka-flat-cluster.mjs` (static +
dynamic relative imports) and from the SCC membership above; existing folders are
reused where the name already matches the cluster. Every one of the 69 flat files
appears exactly once; counts sum to 69.

| Target folder | Count | Flat files |
| --- | ---: | --- |
| `entry/` | 6 | `cli.mjs`, `commands.mjs`, `dispatch.mjs`, `completion-args.mjs`, `startup-hint.mjs`, `format.mjs` (CLI has 34 outgoing edges, 24 to flat modules) |
| `agents/` (existing) | 6 | `bridge.mjs`, `mcp.mjs`, `connect.mjs`, `opencode-observer.mjs`, `opencode-ids.mjs`, `origin.mjs` |
| `hub/` | 6 | `hub.mjs`, `hub-owner.mjs`, `hub-link.mjs`, `watch-wake.mjs`, `interrupt.mjs`, `project-reconnect.mjs` (SCC-1 core) |
| `mission/` | 6 | `mission-scheduler.mjs`, `mission-scheduler-config.mjs`, `mission-supervisor.mjs`, `project-completion.mjs`, `project-sessions.mjs`, `project-evidence.mjs` |
| `runs/` (existing) | 13 | `persistent-runs.mjs`, `run-connector.mjs`, `run-followup.mjs`, `run-snapshots.mjs`, `run-sync.mjs`, `run-sync-loop.mjs`, `run-sync-server.mjs`, `state.mjs`, `memory.mjs`, `trace.mjs`, `transcript.mjs`, `queue.mjs`, `task-envelope.mjs` |
| `delegation/` | 3 | `a2a-protocol.mjs`, `delegation-bridge.mjs`, `delegation.mjs` (SCC-3 core) |
| `packaging/` | 3 | `templates.mjs`, `release-signing.mjs`, `canonical-json.mjs` (SCC-4 already broken) |
| `common/` | 9 | `paths.mjs`, `lock.mjs`, `redact.mjs`, `feature-flags.mjs`, `telemetry.mjs`, `budget.mjs`, `graph.mjs`, `evidence.mjs`, `proc.mjs` (highest in-degree leaves: paths 24, lock 17, redact 13, telemetry 10) |
| `ui/` (existing) | 6 | `ui.mjs`, `rack-view.mjs`, `rack-dashboard.mjs`, `rack-host.mjs`, `rack-launch-receipts.mjs`, `rack-receipt-preload.mjs` |
| `security/` | 5 | `safety-policy.mjs`, `containment.mjs`, `self-edit.mjs`, `keys.mjs`, `mark.mjs` |
| `models/` | 4 | `models.mjs`, `routing.mjs`, `connectors.mjs`, `connector-profile.mjs` |
| `notes/` | 2 | `notes.mjs`, `skills.mjs` |
| **Total** | **69** | All flat root `.mjs` files covered; no mass move performed. |

Caveat: moving files changes relative import specifiers and does **not** by itself
break the 66 cycles — SCC-1 spans `hub/`, `merge/`, `integration/` and `tasks/`,
and SCC-3 spans `delegation/`, `runs/` and `security/`. Folder moves should follow
the cycle burn-down below, not precede it.

## 6. Staged burn-down plan

1. **Stage 0 (delivered):** keep `checkJs:false` + per-file `// @ts-check` at the
   starter set, core-only ESLint warning/error split, and the one enforced
   boundary; gate CI at zero. Do not enable full-tree strictness.
2. **Stage 1 (cheap type wins):** add `// @ts-check` to the high-in-degree leaves
   first — `paths.mjs` (24 importers), `lock.mjs` (17), `redact.mjs` (13),
   `telemetry.mjs` (10), `feature-flags.mjs` (6). Measure after each domain, extend
   `tsconfig.json` opt-in list and `eslint.config.mjs` `scopedFiles` together.
3. **Stage 2 (cycles, small first):** break SCC-2 run-sync trio (3 cycles) by
   extracting pure packet/status helpers into a leaf; then SCC-3 delegation
   (5 cycles) by separating the `safety-policy` audit callback and the spend
   lineage; enforce a core `no-restricted-imports` pair per cycle as it breaks.
4. **Stage 3 (large cycle):** tackle SCC-1 (58 cycles) domain by domain
   (`merge/` → `tasks/` → `integration/` → `hub/`), converting manager/supervisor
   callbacks to injected interfaces so `hub.mjs` stops importing merges that
   import back into the hub. Only then do the folder moves from §5.
5. **Stage 4:** switch from per-file opt-in to per-folder `checkJs:true` once a
   folder is at zero, tighten `strict` per folder, and enable `import/no-cycle`
   (plus `import/no-restricted-paths`) only after adopting an import plugin and
   confirming the scoped set stays green. The 10 `evals/` errors (e.g. TS8024 in
   `evals/graders/exact.mjs`) need their own stage because `tsc` reaches them
   transitively through `scripts/`.

## 7. Verification and residuals

- `npm run lint` → exit 0; `npm run typecheck` → exit 0 (§4).
- Full-tree advisory: 536 `tsc` errors / 22 ESLint warnings / 66 elementary
  cycles — all counted, none silently ignored.
- `npm run pack:check` → exit 0, 203 files, two packs byte-identical, install OK;
  devDependencies do not ship.
- `npm run spec:validate` → exit 0, 19 passed / 0 failed.
- `node --check` on all 15 touched/generated `.mjs` + config files → 15 OK.
- Residuals: no mass file moves, no import plugin, no full-tree strictness, no
  commit/push/PR, no changes to `main`, no live services or real config touched.
  All measurement scripts live only in `%TEMP%`.

## 8. Test runs

**Targeted suites for every touched code file** (release-signing, templates, shim,
bridge, run-store, run-memory, run-invariants):

```
$ node --test --import ./test/setup-env.mjs test/release-signing.test.mjs test/templates.test.mjs \
    test/shim.test.mjs test/bridge.test.mjs test/run-store-log.test.mjs \
    test/run-memory.test.mjs test/run-invariants.test.mjs
ℹ tests 49
ℹ pass 49
ℹ fail 0
ℹ duration_ms 131381.5046
TARGETED_TEST_EXIT=0
```

`test/setup-env.mjs` redirects `SILKA_CONFIG_DIR`/`SILKA_DATA_DIR` to fresh
`os.tmpdir()` directories, so no real `~/.config/silka` was touched.

**Full suite (bounded):** `npm test` was started with a 20-minute wall cap on this
heavily contended machine (sibling sessions were running their own suites). The
harness terminated the wrapper at the cap (exit 143 / SIGTERM), and no orphan from
this run remained. The captured output (`%TEMP%\silka-npm-test.txt`, 266 lines)
contains **259 completed test lines, zero failing lines and no final TAP summary**;
the suite result is therefore **pending integrator-side** and is not claimed as
green here. Per the work-package rule, no further full-suite retries were made.
The two older `node --test` trees seen in the process list belonged to sibling
sessions and were left untouched.

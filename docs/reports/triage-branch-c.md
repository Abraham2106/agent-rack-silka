# TRIAGE-C-CONTEXT-DELETE — `src/silka/context/` deletion by proof

Base `5026656` on `triage/c-context-delete`. Changes left **uncommitted**. No push/merge/PR, no live services, no real `~/.config/silka`, no new dependencies.

## Measurement reconciliation

Integrator measurement re-verified at base with `git grep -c '^'`: **10 files, 347 lines**
(assemble 61, budget 31, conventions 22, paths 14, pointers 28, providers 28, ref-store 59, repo-package 54, structure 30, verify-commands 20).

Standing claim of seven modules / 236 lines does **not** reconcile at this HEAD under that count (347) or non-empty-line count (315). Per-file verdicts below decide the truth: **8 dead = 274 lines, 2 live = 73 lines**. The claim missed the live `api-dispatch → ref-store → paths` chain (see table).

## Searches run (pre-deletion, whole worktree unless scoped)

1. `grep` `silka/context|context/(assemble|budget|conventions|paths|pointers|providers|ref-store|repo-package|structure|verify-commands)` — found `test/context.test.mjs:6-9` and `src/silka/codemode/api-dispatch.mjs:16`.
2. `grep` filenames `assemble\.mjs|budget\.mjs|…|verify-commands\.mjs` — disambiguated `src/silka/budget.mjs` and `src/silka/paths.mjs` (top-level, different files, heavily imported) from `context/budget.mjs` / `context/paths.mjs`.
3. `grep` exported symbols: `assembleTaskContext|ASSEMBLY_ORDER|applySectionBudget|readConventionExcerpts|assignmentPointers|resolveContextProviders|graphifyContextProvider|noopContextProvider`; `storeContextBody|getContextRef|resetContextRefStore|ensureRepoPackage|repoPackageSha|readRepoPackage|PACKAGE_SECTION_ORDER|repoStructure|verifyCommands`; `contextDir|contextRefsDir`; `packagePath`.
4. `grep` `context/` scoped to `src/` (only api-dispatch import + a comment in repo-package), `scripts/` (none), `evals/` (none); `grep` `context` in `src/silka/cli.mjs` (none) and `package.json` (only `@modelcontextprotocol/sdk`).
5. `package.json`: `bin.silka = src/silka/cli.mjs`, `files` includes `src/` wholesale, no `exports` field, no per-module entry.
6. Dynamic/string-built paths: `grep` `import\(\s*[`'"][^`'"]*context`, `require\(…context…`, `'context'|"context"|path.join(…context` in `src/` (only `context/paths.mjs` joining its own `.silka/context` data dir, and an unrelated resolver callback param in `codemode/sandbox-preload.mjs`); non-literal `import(` in `src/scripts/evals/test/shims` (only `scripts/repro-bug05.mjs` template imports of `hub/tasks/*`, no `context/`).
7. Node resolver script (temp dir, not in repo) resolving relative static/re-export/dynamic-literal/`require` specifiers against `src/silka/context/*.mjs` over 325 files in `src,scripts,evals,test,shims` — required because of the `budget`/`paths` basename collisions. Results below.
8. Doc references: `grep` in `ARCHITECTURE.md`, `README.md`, `README.es.md`, `CLAUDE.md`, `docs/`, `openspec/` for `context/|silka/context|assembleTaskContext|…`.

## Per-file verdicts

| File (lines) | Importers (resolver, pre-deletion) | Verdict |
|---|---|---|
| `assemble.mjs` (61) | `test/context.test.mjs:6` only | **DELETE** |
| `budget.mjs` (31) | `context/assemble.mjs:2` (dead), `test/context.test.mjs:8` | **DELETE** (chain) |
| `conventions.mjs` (22) | `context/repo-package.mjs:6` (dead) only | **DELETE** (chain) |
| `paths.mjs` (14) | `context/ref-store.mjs:7` (**live**), `context/repo-package.mjs:7` (dead) | **KEEP** — kept ref-store imports it; reclassified, ref-store logic untouched |
| `pointers.mjs` (28) | `context/assemble.mjs:3` only | **DELETE** (chain) |
| `providers.mjs` (28) | `context/assemble.mjs:5` only | **DELETE** (chain) |
| `ref-store.mjs` (59) | `codemode/api-dispatch.mjs:16` (**live**: `getContextRef` used at `:84` for `silka.get` `ctx:` refs), `context/budget.mjs:1` (dead), `test/context.test.mjs:9` | **KEEP** |
| `repo-package.mjs` (54) | `context/assemble.mjs:4` (dead), `test/context.test.mjs:7` | **DELETE** (chain) |
| `structure.mjs` (30) | `context/repo-package.mjs:8` only | **DELETE** (chain) |
| `verify-commands.mjs` (20) | `context/repo-package.mjs:9` only | **DELETE** (chain) |

Dead chain: `assemble → {budget, pointers, providers, repo-package → {conventions, structure, verify-commands}}`. The `repo-package → paths` and `budget → ref-store` edges die with their importers, but `paths`/`ref-store` survive via the live api-dispatch edge. Nothing kept imports a deleted file (post-deletion resolver: deleted files `NONE`; `ref-store` importers = api-dispatch + trimmed test; `paths` importer = ref-store).

## Test fate — `test/context.test.mjs` (63 lines at base): mixed, trimmed

- T-CX-01 (assemble/repo-package) and T-CX-02 (budget subject): dead-only → deleted with their modules.
- `silka.get resuelve ctx:`: live subject (dispatcher → `getContextRef` in ref-store, the only positive `ctx:` dispatcher test) but its setup used dead `applySectionBudget`. **Trimmed, not deleted:** setup now calls live `storeContextBody(root, …)` from ref-store directly; dispatcher assertion unchanged. File is now 22 lines.

## Doc references

- `ARCHITECTURE.md:28` one-liner updated: context assembly clause replaced (`ref-store`/`paths` remain for `silka.get`). `README.md` has no such reference. ADR-0023 file, OpenSpec specs, and `archive/` left untouched (historical/immutable per scope).

## Proof runs

- Targeted: `node --test --import ./test/setup-env.mjs test/context.test.mjs` → 1 test, 1 pass.
- Full `npm test` run 1: exit 1 with two timing failures in `test/merge-jobs.test.mjs` (`en_cola_mezcla` vs expected `reparando`, 17–18s each; that file imports no context module). Isolated rerun of that file: 3/3 pass. Full rerun: **exit 0 — tests 742, pass 741, fail 0, cancelled 0, skipped 1, todo 0** (the 1 skip is the expected Windows POSIX-symlink skip).
- `npm run pack:check`: before **199 files** OK → after **191 files** OK (exactly −8 deleted src files; two packs byte-identical, packaged CLI `--help` OK).
- E2E delegation script **not run**: grep + resolver show zero `context/` imports under `scripts/` (not import-relevant), and it spawns hub/desktop stdio sessions (live-service adjacent, excluded by brief; not cheap). Suite (dispatcher→ref-store coverage in trimmed context test plus codemode/tasks tests) + pack check (fresh-unpack CLI run) suffice as demo-level proof for deleting internal modules.

## Net line change (tracked diff, this report untracked and excluded)

`git diff --shortstat`: **10 files changed, 7 insertions(+), 322 deletions(-)**.
Own count (`git diff --numstat`): deleted src 274/0 + `test/context.test.mjs` 6/47 + `ARCHITECTURE.md` 1/1 = **7 insertions, 322 deletions; net 315 lines removed**.

Result in one line: 8 of 10 context modules proven dead and deleted (274 lines); `ref-store.mjs` + `paths.mjs` proven live via Code Mode `silka.get` and kept untouched.

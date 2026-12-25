// ESLint flat config (core rules only, no plugins in this wave).
//
// Staged adoption (see docs/reports/triage-types-lint.md):
// - Base block: warnings over src/, shims/, scripts/ (advisory debt counts).
// - Scoped block below: errors over the starter set that is at zero.
//   The scoped set is kept identical to the // @ts-check set in
//   tsconfig.json so CI gates one reviewed surface, not two divergent ones.
//
// Boundary enforcement (burn-down, NOT active): core ESLint has no import
// rule. When a future wave adopts eslint-plugin-import (or an equivalent
// checker), enable import/no-cycle with this exact known-cycle list from the
// 2026-12-10 audit (67 elementary cycles in 4 SCCs; 66 in 3 SCCs remain
// after this wave broke SCC-4, see below):
//   SCC-1 hub/tasks/merge/integration (15 files, 57 elementary cycles):
//     hub.mjs, merge/{owner,queue,recover,runner,supervisor}.mjs,
//     integration/{runner,verify}.mjs,
//     tasks/{accept,jobs,manager,setup,supervisor,verify,workspace}.mjs
//   SCC-2 run-sync trio (3 elementary cycles): run-sync.mjs,
//     run-sync-server.mjs, run-sync-loop.mjs
//   SCC-3 delegation/persistent (5 elementary cycles): a2a-protocol.mjs,
//     delegation-bridge.mjs, persistent-runs.mjs, run-connector.mjs,
//     runs/spend-marking.mjs, safety-policy.mjs
//   SCC-4 (1 elementary cycle): release-signing.mjs <-> templates.mjs
//     BROKEN in this wave: canonicalJson() extracted to the leaf
//     canonical-json.mjs (re-exported from templates.mjs), and the edge
//     release-signing.mjs -> templates.mjs is forbidden by the active
//     no-restricted-imports block at the bottom of this file.
// Do not uncomment aspirational rules here until the checker is adopted and
// the scoped set above is green under them.

import importX from "eslint-plugin-import-x";

const nodeGlobals = {
  AbortController: "readonly",
  AbortSignal: "readonly",
  Buffer: "readonly",
  TextDecoder: "readonly",
  TextEncoder: "readonly",
  URL: "readonly",
  URLSearchParams: "readonly",
  __dirname: "readonly",
  __filename: "readonly",
  clearImmediate: "readonly",
  clearInterval: "readonly",
  clearTimeout: "readonly",
  console: "readonly",
  fetch: "readonly",
  Response: "readonly",
  global: "readonly",
  globalThis: "readonly",
  performance: "readonly",
  process: "readonly",
  setImmediate: "readonly",
  setInterval: "readonly",
  setTimeout: "readonly",
};

// Starter set: identical to the // @ts-check set in tsconfig.json.
const scopedFiles = [
  "src/silka/runs/**/*.mjs",
  "shims/agent-shim.mjs",
  "src/silka/bridge.mjs",
];

const warnRules = {
  "no-unused-vars": [
    "warn",
    {
      vars: "all",
      args: "all",
      caughtErrors: "all",
      ignoreRestSiblings: true,
      varsIgnorePattern: "^_",
      argsIgnorePattern: "^_",
      caughtErrorsIgnorePattern: "^_",
    },
  ],
  eqeqeq: ["warn", "always", { null: "ignore" }],
  "no-constant-condition": "warn",
  "no-undef": "warn",
  "no-dupe-keys": "warn",
  "no-duplicate-case": "warn",
  "no-empty": ["warn", { allowEmptyCatch: true }],
  "no-unreachable": "warn",
  "no-fallthrough": "warn",
  "no-self-assign": "warn",
  "no-prototype-builtins": "warn",
  "use-isnan": "warn",
  "valid-typeof": "warn",
  "no-unsafe-optional-chaining": "warn",
  "no-cond-assign": ["warn", "except-parens"],
  "no-sparse-arrays": "warn",
  "no-shadow": "warn",
  "consistent-return": "warn",
  "prefer-const": "warn",
  "import-x/no-cycle": "warn",
  "import-x/no-unused-modules": ["warn", { unusedExports: true, src: ["src", "shims", "scripts", "evals", "test"], ignoreUnusedTypeExports: true }],
  // Deliberately NOT enabled: no-control-regex. The codebase intentionally
  // matches \x00-\x1f in sanitizers (26 tree-wide hits at adoption, e.g.
  // bridge.mjs, runs/approvals.mjs); rewriting them is churn, not a fix.
  // Deliberately NOT enabled: no-await-in-loop (existing eslint-disable
  // directives for it are retained; see linterOptions below).
};

const errorRules = Object.fromEntries(
  Object.entries(warnRules).map(([name, value]) => {
    if (Array.isArray(value)) return [name, ["error", ...value.slice(1)]];
    return [name, "error"];
  }),
);

export default [
  {
    ignores: [
      "node_modules/**",
      "docs/**",
      "evals/**",
      "openspec/**",
      "archive/**",
    ],
  },
  {
    files: ["src/**/*.mjs", "shims/**/*.mjs", "scripts/**/*.mjs", "test/**/*.mjs", "eslint.config.mjs"],
    // Existing code carries eslint-disable comments for no-await-in-loop,
    // which this wave deliberately does not enable; reporting those 11
    // directives as unused would be pure noise in every advisory run.
    linterOptions: { reportUnusedDisableDirectives: "off" },
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: nodeGlobals,
    },
    // All tracked source is at zero for these rules (scripts/ratchet.mjs),
    // so they are errors tree-wide, not advisory.
    plugins: { "import-x": importX },
    rules: errorRules,
  },
  {
    // The page of `silka ensembles serve`: the same rules, in a browser.
    files: ["src/silka/page/*.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: Object.fromEntries(["addEventListener", "cancelAnimationFrame", "clearTimeout", "console", "document", "fetch", "innerWidth", "localStorage", "location",
        "matchMedia", "navigator", "performance", "requestAnimationFrame", "setInterval", "setTimeout", "ResizeObserver"].map(name => [name, "readonly"])),
    },
    plugins: { "import-x": importX },
    rules: errorRules,
  },
  {
    files: scopedFiles,
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: nodeGlobals,
    },
    plugins: { "import-x": importX },
    rules: errorRules,
  },
  {
    // The one boundary this wave enforces (core rule, no plugin needed):
    // release-signing.mjs must import canonicalJson from the leaf
    // canonical-json.mjs, never from templates.mjs (which imports
    // release-signing.mjs). npm run lint includes this file for this rule.
    files: ["src/silka/release-signing.mjs"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: nodeGlobals,
    },
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["./templates.mjs", "**/templates.mjs"],
              message:
                "release-signing.mjs must not import templates.mjs (import cycle). Import canonicalJson from ./canonical-json.mjs.",
            },
          ],
        },
      ],
    },
  },
];

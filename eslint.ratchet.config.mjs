// Measuring config for the ratchet: the end-state rule set (recommended-style
// core rules + the beta list) at warning level over src/, shims/, scripts/.
// `npm run lint` keeps using eslint.config.mjs until each rule reaches zero.
import base from './eslint.config.mjs';
import importX from 'eslint-plugin-import-x';

const nodeGlobals = base.find((b) => b.languageOptions?.globals)?.languageOptions.globals;
const warn = {
  "no-unused-vars": ["warn", { vars: "all", args: "all", caughtErrors: "all", ignoreRestSiblings: true, varsIgnorePattern: "^_", argsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" }],
  eqeqeq: ["warn", "always", { null: "ignore" }],
  "no-shadow": "warn",
  "consistent-return": "warn",
  "prefer-const": "warn",
  "no-undef": "warn", "no-dupe-keys": "warn", "no-duplicate-case": "warn", "no-empty": ["warn", { allowEmptyCatch: true }],
  "no-unreachable": "warn", "no-fallthrough": "warn", "no-self-assign": "warn", "no-prototype-builtins": "warn",
  "use-isnan": "warn", "valid-typeof": "warn", "no-unsafe-optional-chaining": "warn", "no-cond-assign": ["warn", "except-parens"],
  "no-sparse-arrays": "warn", "no-constant-condition": "warn",
  "import-x/no-cycle": "warn",
  "import-x/no-unused-modules": ["warn", { unusedExports: true, src: ["src", "shims", "scripts", "evals", "test"], ignoreUnusedTypeExports: true }],
};
export default [
  { ignores: ["node_modules/**", "docs/**", "evals/**", "openspec/**", "archive/**"] },
  { files: ["src/**/*.mjs", "shims/**/*.mjs", "scripts/**/*.mjs", "test/**/*.mjs"], linterOptions: { reportUnusedDisableDirectives: "off" },
    plugins: { "import-x": importX },
    languageOptions: { ecmaVersion: "latest", sourceType: "module", globals: nodeGlobals }, rules: warn },
];

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

/**
 * Workspace recipe (`silka.json` at the root of the repo, versioned). Describe how it is prepared,
 * A task worktree is lifted and closed. Without the file, Silka behaves as before.
 *
 * Forma:
 *   {
 *     "setup":   "npm install" | ["cmd1", "cmd2"] | { "win": ..., "posix": ... },
 *     "run":     { "dev": "npm run dev", "api": { "win": "...", "posix": "..." } },
 *     "archive": "...",                        (mismas variantes que setup)
 *     "copy":    [".env*"],                    (patrones; ver workspace.mjs)
 *     "ports": 10, (size of the adjoining range per task)
 *     "runMode": "concurrent" | "exclusive",
 *     "shell":   "pwsh" | "cmd" | "bash",
 *     "automaticMemory": true | false
 *   }
 */

export const RECIPE_FILE = 'silka.json';
export const DEFAULT_PORT_COUNT = 10;
export const RUN_MODES = Object.freeze(['concurrent', 'exclusive']);
export const SHELLS = Object.freeze(['pwsh', 'cmd', 'bash']);
const KEYS = Object.freeze(['setup', 'run', 'archive', 'copy', 'ports', 'runMode', 'shell', 'automaticMemory']);
const NAME_RE = /^[A-Za-z0-9][\w-]{0,40}$/;

/**
 * A command string, a list of commands, or `{win, posix}` variants thereof.
 * @typedef {string | string[] | { win?: CommandSpecValue, posix?: CommandSpecValue }} CommandSpecValue
 */
/**
 * Validated recipe (`silka.json` normalized by `validateRecipe`).
 * @typedef {{ setup: CommandSpecValue | null, run: Record<string, CommandSpecValue>, archive: CommandSpecValue | null, copy: string[], ports: number, runMode: string, shell: string | null, automaticMemory: boolean }} Recipe
 */
/**
 * Raw recipe JSON before validation.
 * @typedef {{ [key: string]: unknown, setup?: unknown, archive?: unknown, run?: unknown, copy?: unknown, ports?: unknown, runMode?: unknown, shell?: unknown, automaticMemory?: unknown }} RecipeRaw
 */

/** A command or command list; optional `win` / `posix` variants.
 * @param {unknown} value
 * @param {string} where
 * @param {string[]} errors
 * @returns {void}
 */
function checkCommandSpec(value, where, errors) {
  if (value == null) return;
  if (typeof value === 'string') {
    if (!value.trim()) errors.push(`${where}: command is empty`);
    return;
  }
  if (Array.isArray(value)) {
    if (!value.every((/** @type {unknown} */ c) => typeof c === 'string' && c.trim())) errors.push(`${where}: each command must be non-empty text`);
    return;
  }
  if (typeof value === 'object') {
    const record = /** @type {Record<string, unknown>} */ (value);
    const keys = Object.keys(value);
    const bad = keys.filter((k) => k !== 'win' && k !== 'posix');
    if (bad.length) errors.push(`${where}: variantes desconocidas (${bad.join(', ')}); solo win y posix`);
    if (!keys.length) errors.push(`${where}: the object of variants is empty`);
    for (const k of keys) checkCommandSpec(record[k], `${where}.${k}`, errors);
    return;
  }
  errors.push(`${where}: text, list or {win, posix} was expected`);
}

/**
 * Valid the raw recipe. Return the standard recipe and list of errors (empty if valid).
 * The unknown keys are error: a type (e.g. "runmode") should not pass in silence.
 */
/**
 * @param {unknown} raw
 * @returns {{ recipe: Recipe | null, errors: string[] }}
 */
export function validateRecipe(raw) {
  /** @type {string[]} */
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { recipe: null, errors: ['silka.json must contain a JSON object'] };
  }
  const record = /** @type {RecipeRaw} */ (raw);
  for (const key of Object.keys(raw)) {
    if (!KEYS.includes(key)) errors.push(`unknown key: ${key}`);
  }
  checkCommandSpec(record.setup, 'setup', errors);
  checkCommandSpec(record.archive, 'archive', errors);

  /** @type {Record<string, CommandSpecValue>} */
  const run = {};
  if (record.run != null) {
    if (typeof record.run !== 'object' || Array.isArray(record.run)) {
      errors.push('run: expected an object that maps names to commands');
    } else {
      for (const [name, cmd] of Object.entries(record.run)) {
        if (!NAME_RE.test(name)) errors.push(`run: invalid name "${name}" (letters, numbers, - and _)`);
        checkCommandSpec(cmd, `run.${name}`, errors);
        run[name] = /** @type {CommandSpecValue} */ (cmd);
      }
    }
  }

  /** @type {string[]} */
  let copy = [];
  if (record.copy != null) {
    if (!Array.isArray(record.copy) || !record.copy.every((/** @type {unknown} */ p) => typeof p === 'string' && p.trim())) {
      errors.push('copy: a list of text patterns was expected');
    } else {
      copy = record.copy.map((/** @type {string} */ p) => p.trim());
    }
  }

  let ports = DEFAULT_PORT_COUNT;
  if (record.ports != null) {
    if (!Number.isInteger(/** @type {number} */ (record.ports)) || /** @type {number} */ (record.ports) < 1 || /** @type {number} */ (record.ports) > 100) {
      errors.push('ports: an integer between 1 and 100 was expected');
    } else {
      ports = /** @type {number} */ (record.ports);
    }
  }

  const runMode = /** @type {string} */ (record.runMode ?? 'concurrent');
  if (!RUN_MODES.includes(runMode)) errors.push(`runMode must be ${RUN_MODES.join(' or ')}`);

  const shell = /** @type {string | null} */ (record.shell ?? null);
  if (shell !== null && !SHELLS.includes(shell)) errors.push(`shell must be ${SHELLS.join(', ')}`);

  if (Object.hasOwn(raw, 'automaticMemory') && typeof record.automaticMemory !== 'boolean') {
    errors.push('automaticMemory: se esperaba true o false');
  }
  if (errors.length) return { recipe: null, errors };
  return {
    recipe: {
      setup: /** @type {CommandSpecValue} */ (record.setup ?? null),
      run,
      archive: /** @type {CommandSpecValue} */ (record.archive ?? null),
      copy,
      ports,
      runMode,
      shell,
      automaticMemory: /** @type {boolean} */ (record.automaticMemory ?? true),
    },
    errors: [],
  };
}

/**
 * Read `silka.json` from the root of the repo. `present: false` if it does not exist (behavior of before).
 * A file that does not stop or is not valid is not ignored in silence: `errors` says so.
 */
/**
 * @param {string} repoRoot
 * @returns {{ present: boolean, recipe: Recipe | null, errors: string[], file: string }}
 */
export function readRecipe(repoRoot) {
  const file = path.join(path.resolve(repoRoot), RECIPE_FILE);
  if (!fs.existsSync(file)) return { present: false, recipe: null, errors: [], file };
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    return { present: true, recipe: null, errors: [`silka.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`], file };
  }
  const { recipe, errors } = validateRecipe(raw);
  return { present: true, recipe, errors, file };
}

// No recipe keeps the current default. Invalid settings never cause optional writes or prompt injection.
/**
 * @param {string} repoRoot
 * @returns {boolean}
 */
export function automaticMemoryEnabled(repoRoot) {
  const { present, recipe } = readRecipe(repoRoot);
  return !present || recipe?.automaticMemory === true;
}

/**
 * Choose the variant of a command for the platform: `{win, posix}` - > the one that touches.
 * without variants is valid for all. Return `null` if there is nothing for this platform.
 */
/**
 * @param {unknown} value
 * @param {string} [platform]
 * @returns {string | string[] | null}
 */
export function pickVariant(value, platform = process.platform) {
  if (value == null) return null;
  if (typeof value === 'string' || Array.isArray(value)) return value;
  const key = platform === 'win32' ? 'win' : 'posix';
  const record = /** @type {Record<string, unknown>} */ (value);
  return /** @type {string | string[] | null} */ (record[key] ?? null);
}

/** List of commands (text or list) already chosen for the platform.
 * @param {unknown} value
 * @param {string} [platform]
 * @returns {string[]}
 */
export function commandsFor(value, platform = process.platform) {
  const picked = pickVariant(value, platform);
  if (picked == null) return [];
  return (Array.isArray(picked) ? picked : [picked]).map((c) => String(c).trim()).filter(Boolean);
}

/**
 * It replaces `${NAME}` with the value of `env` BEFORE launching the shell. So `${SILKA_PORT}` expands
 * same in pwsh, cmd and bash (each shell has a different syntax for variables).
 * is not in `env` is left as.
 */
/**
 * @param {string} cmd
 * @param {Record<string, string>} [env]
 * @returns {string}
 */
export function expandCommand(cmd, env = {}) {
  return String(cmd).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, name) =>
    Object.prototype.hasOwnProperty.call(env, name) ? String(env[/** @type {string} */ (name)]) : whole);
}

/** @type {string | null | undefined} */
let gitBashCache;
/** bash.exe path from Git for Windows. Avoid WSL's bash (System32). */
function gitBashPath() {
  if (gitBashCache !== undefined) return gitBashCache;
  gitBashCache = null;
  const where = spawnSync('where.exe', ['git'], { encoding: 'utf8', windowsHide: true });
  for (const gitExe of String(where.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
    const candidate = path.resolve(path.dirname(gitExe), '..', 'bin', 'bash.exe');
    if (fs.existsSync(candidate)) { gitBashCache = candidate; break; }
  }
  return gitBashCache;
}

/** @type {string | undefined} */
let pwshCache;
/**
 * @returns {string}
 */
function windowsPowerShell() {
  if (pwshCache !== undefined) return pwshCache;
  const probe = spawnSync('where.exe', ['pwsh'], { encoding: 'utf8', windowsHide: true });
  pwshCache = probe.status === 0 ? 'pwsh' : 'powershell.exe';
  return pwshCache;
}

/**
 * How to launch `cmd` with the declared shell. Returns {file, args, verbatism} for spawn.
 * Windows: pwsh (pwsh o powershell.exe), cmd o bash de Git. Posix: sh/bash.
 */
/**
 * @param {string | null | undefined} shell
 * @param {string} cmd
 * @param {string} [platform]
 * @returns {{ file: string, args: string[], verbatim: boolean }}
 */
export function shellInvocation(shell, cmd, platform = process.platform) {
  const chosen = shell || (platform === 'win32' ? 'cmd' : 'bash');
  if (platform === 'win32') {
    if (chosen === 'cmd') {
      return { file: 'cmd.exe', args: ['/d', '/s', '/c', `"${cmd}"`], verbatim: true };
    }
    if (chosen === 'pwsh') {
      return { file: windowsPowerShell(), args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', cmd], verbatim: false };
    }
    if (chosen === 'bash') {
      const bash = gitBashPath();
      if (!bash) throw new Error('shell bash: I do not find bash.exe from Git for Windows (I do not use WSL)');
      return { file: bash, args: ['-c', cmd], verbatim: false };
    }
    throw new Error(`unknown shell: ${chosen}`);
  }
  if (chosen === 'cmd' || chosen === 'pwsh') {
    throw new Error(`shell ${chosen} solo existe en Windows en esta receta`);
  }
  return { file: 'bash', args: ['-c', cmd], verbatim: false };
}

/** The effective Shell of the recipe (the declared or the platform).
 * @param {{ shell?: string | null } | null | undefined} recipe
 * @param {string} [platform]
 * @returns {string}
 */
export function effectiveShell(recipe, platform = process.platform) {
  if (recipe?.shell) return recipe.shell;
  return platform === 'win32' ? 'cmd' : 'bash';
}

/**
 * Standard task variables (FR-TK-14). `SILKA_PORT` is the first port of the range; the
 * `SILKA_PORT_n` that already existed are preserved.
 */
/**
 * @param {{ taskId?: string, worktreePath?: string, rootPath?: string, workspaceName?: string, defaultBranch?: string, ports?: readonly number[] }} options
 * @returns {Record<string, string>}
 */
export function workspaceEnv({ taskId, worktreePath, rootPath, workspaceName, defaultBranch, ports = [] }) {
  /** @type {Record<string, string>} */
  const env = {};
  (ports || []).forEach((p, i) => { env[`SILKA_PORT_${i + 1}`] = String(p); });
  if (ports && ports.length) env.SILKA_PORT = String(ports[0]);
  if (worktreePath) env.SILKA_WORKSPACE_PATH = path.resolve(worktreePath);
  if (rootPath) env.SILKA_ROOT_PATH = path.resolve(rootPath);
  if (workspaceName) env.SILKA_WORKSPACE_NAME = String(workspaceName);
  if (taskId) env.SILKA_TASK_ID = String(taskId);
  if (defaultBranch) env.SILKA_DEFAULT_BRANCH = String(defaultBranch);
  return env;
}

#!/usr/bin/env node
// He runs the same tasks on two roads from the same commit and writes the report (TB-01).
//   node scripts/benchmark/run.mjs --help
//   node scripts/benchmark/run.mjs --confirmar-gasto     (consume cuota real del proveedor)
// Without --confirmar-gasto just print the plan and call no supplier.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { managerUsageFromClaudeJson, opencodeUsageFromJsonl } from './usage.mjs';
import { buildQualityRecord, outOfScopeCount } from './quality.mjs';
import { LIMITS, buildReport, writeReport } from './report.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..');
export const TASKS_FILE = path.join(here, 'tasks.json');
export const REPORTS_DIR = path.join(repoRoot, 'docs', 'benchmarks');
export const BENCH_PREFIX = 'silka-bench-';
export const OPENCODE_TIMEOUT_MS = 15 * 60 * 1000;
export const SILKA_HINT =
  'Para esta tarea delega el trabajo de código con la API de Silka (silka_execute) en vez de editar archivos tú mismo. ' +
  'Resume el resultado en una línea.';

/** Instruction of the path with Silka when the manager is OpenCode: uses silka _ equite (MCP agent-rack). */
export function opencodeSilkaHint(workspace, model) {
  return (
    `Para esta tarea NO edites archivos tú mismo: delega con la herramienta silka_execute (servidor MCP agent-rack). ` +
    `Lee src/silka/codemode/silka.d.ts para la API. En el código llama a silka.launch({ title, scope, verify, agent: 'opencode', ` +
    `model: '${model}', prompt, workspace: '${workspace}' }) y luego silka.waitAll([...]). Resume el resultado en una línea.`
  );
}

/** Extra report limits that depend on the run (not code): Silka actually used, or not. */
export function silkaCallsLimit(silkaResults) {
  const counted = silkaResults.filter((r) => r.silkaCalls != null);
  if (counted.length === 0) return [];
  const without = counted.filter((r) => r.silkaCalls === 0).length;
  if (without === 0) return [];
  return [
    `${without} of ${counted.length} tasks in Silka mode did not call silka_execute. These figures do not establish performance for delegated work.`,
  ];
}

/** Limits of a run for invalid tasks (the main repo was touched) or with a time limit achieved. */
export function runLimits(results) {
  const out = [];
  const invalid = results.filter((r) => r.invalid);
  if (invalid.length > 0) {
    const list = invalid.map((r) => `${r.taskId} (${r.path}): ${r.invalid}`).join('; ');
    out.push(`Invalid tasks with no quality measurement: ${list}. Their token usage is still counted.`);
  }
  const timed = results.filter((r) => r.timedOut);
  if (timed.length > 0) {
    out.push(`${timed.length} runs stopped at the ${OPENCODE_TIMEOUT_MS / 60000}-minute timeout; reported usage may be incomplete.`);
  }
  return out;
}

const USAGE = `Usage: node scripts/benchmark/run.mjs [--confirm-spend] [--provider claude|opencode] [--standalone-model m] [--silka-model m]

Runs the tasks from scripts/benchmark/tasks.json in standalone mode and with Silka,
starting from the current commit in a clean worktree, then writes docs/benchmarks/<date>.md.
--provider opencode uses \`opencode run --format json\` (use provider/model IDs).
Without --confirm-spend, print the plan without calling a provider.`;

/** Load and value the fixed set of tasks. Also return your hash for the report. */
export function loadTasks(file = TASKS_FILE) {
  const raw = fs.readFileSync(file, 'utf8');
  const data = JSON.parse(raw);
  const tasks = Array.isArray(data.tasks) ? data.tasks : [];
  if (tasks.length < 3) throw new Error(`The benchmark requires at least 3 tasks; found ${tasks.length}.`);
  for (const t of tasks) {
    if (!t.id || !t.verify || !Array.isArray(t.permitidos)) throw new Error(`Incomplete task: ${t.id || '(no ID)'}`);
  }
  return { tasks, hash: crypto.createHash('sha256').update(raw).digest('hex') };
}

// ---------------------------------------------------------------------------
// Processes: each command is run with its Node PID and its tree is closed with taskkill / T.
// ---------------------------------------------------------------------------

/** Taskkill arguments to close the tree of a Windows PID (ps are never used). */
export function killTreeArgs(pid) {
  return ['/PID', String(pid), '/T', '/F'];
}

export function killProcessTree(pid) {
  if (!pid) return false;
  if (process.platform === 'win32') {
    return spawnSync('taskkill', killTreeArgs(pid), { encoding: 'utf8', windowsHide: true }).status === 0;
  }
  try {
    process.kill(pid, 'SIGKILL');
    return true;
  } catch {
    return false;
  }
}

/** Run a shell command and return your output. If time is over, close the tree of your PID. */
export function runProcess(cmd, { cwd, env, timeoutMs = OPENCODE_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, { cwd, env, shell: true, windowsHide: true });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child.pid);
    }, timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ status: null, stdout, stderr: `${stderr}${err.message}`, timedOut });
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr, timedOut });
    });
  });
}

/** It counts the system's opencode.exe processes (only to record if any were left at the end). */
export function countOpencodeProcesses() {
  if (process.platform !== 'win32') return null;
  const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq opencode.exe', '/NH'], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) return null;
  return r.stdout.split(/\r?\n/).filter((l) => /opencode\.exe/i.test(l)).length;
}

// ---------------------------------------------------------------------------
// Main repo: the agent must not touch it. If he touches it, the task is invalid.
// ---------------------------------------------------------------------------

function gitOut(args, cwd) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}

/** true if the repo tree has changes (tracked or untraced, not to mention ignored). */
export function repoTouched(repo) {
  const status = gitOut(['status', '--porcelain'], repo);
  return status == null ? true : status.trim() !== '';
}

/**
 * Save the rep changes in a patch and leave it clean (HEAD). It is only used when the task is
 * invalid: the repo was clean at the start (gitClean), so the only thing that is removed is what the agent wrote.
 */
export function restoreRepo(repo, patchFile) {
  const diff = gitOut(['diff', 'HEAD', '--binary'], repo) ?? '';
  const untracked = gitOut(['ls-files', '--others', '--exclude-standard'], repo) ?? '';
  fs.writeFileSync(patchFile, `${diff}\n# sin rastrear:\n${untracked}`, 'utf8');
  spawnSync('git', ['reset', '--hard', 'HEAD'], { cwd: repo, encoding: 'utf8' });
  spawnSync('git', ['clean', '-fd'], { cwd: repo, encoding: 'utf8' });
  return patchFile;
}

// ---------------------------------------------------------------------------
// Running by task and path.
// ---------------------------------------------------------------------------

/**
 * Run a task on a path. `runner` returns the manager's output and the result of the check.
 * If the main repo was changed after the agent ran, the task is invalid:
 * The patch is kept, the repo is restored and does not count quality (spent tokens do count).
 */
async function runOne({ path: pathName, task, commit, runner, workdirFor, model, repo }) {
  const { dir, cleanup } = await workdirFor(pathName, commit, task);
  try {
    const out = await runner(task, { workdir: dir, commit, path: pathName });
    // Cada runner puede traer su propio uso (OpenCode); if not, the JSON de `claude -p`.
    const usage = out.usage ?? managerUsageFromClaudeJson(out.stdout);
    const base = { taskId: task.id, path: pathName, usage, silkaCalls: out.silkaCalls ?? null, timedOut: Boolean(out.timedOut) };
    if (repo && repoTouched(repo)) {
      const patch = path.join(os.tmpdir(), `bench-invalida-${pathName}-${task.id}-${Date.now()}.patch`);
      restoreRepo(repo, patch);
      const { quality, sources } = buildQualityRecord({ id: task.id, agent: pathName === 'solo' ? 'manager-solo' : 'manager-silka', model });
      return { ...base, invalid: `el repo principal quedó con cambios (parche guardado en ${patch})`, quality, sources };
    }
    const outOfScope = out.changedFiles ? outOfScopeCount(out.changedFiles, task.permitidos) : null;
    const { quality, sources } = buildQualityRecord({
      id: task.id,
      agent: pathName === 'solo' ? 'manager-solo' : 'manager-silka',
      model,
      verify: out.verify,
      firstPass: out.firstPass,
      mergeBroke: out.mergeBroke,
      repairs: out.repairs,
      outOfScope,
    });
    return { ...base, quality, sources };
  } finally {
    await cleanup();
  }
}

/**
 * It runs all the tasks along both roads. Both are from the same `commit` and the same task file.
 * @param {object} p
 * @param {string} p.commit
 * @param {object[]} p.tasks
 * @param {string} p.tasksHash
 * @param {{solo: Function, silka: Function}} p.runners  (task, {workdir, commit, path}) => {stdout, verify, firstPass, mergeBroke, repairs, changedFiles}
 * @param {Function} p.workdirFor  (path, commit, task) => {dir, cleanup}
 * @param {{solo?: string, silka?: string}} [p.models]
 * @param {Date} [p.now]
 * @param {string[]} [p.extraLimits] límites propios de la corrida (p. ej. proveedor sin aislar)
 * @param {string} [p.repo] repo principal que el agente no debe tocar (guarda de tareas inválidas)
 */
export async function runBenchmark({ commit, tasks, tasksHash, runners, workdirFor, models = {}, now = new Date(), extraLimits = [], repo }) {
  if (!commit) throw new Error('A base commit is required.');
  const date = now.toISOString().slice(0, 10);
  const solo = [];
  const silka = [];
  for (const task of tasks) {
    solo.push(await runOne({ path: 'solo', task, commit, runner: runners.solo, workdirFor, model: models.solo, repo }));
    silka.push(await runOne({ path: 'silka', task, commit, runner: runners.silka, workdirFor, model: models.silka, repo }));
  }
  const limits = [...LIMITS, ...extraLimits, ...silkaCallsLimit(silka), ...runLimits([...solo, ...silka])];
  const markdown = buildReport({ date, commit, tasksHash, models: { solo: models.solo, silka: models.silka }, solo, silka, limits });
  return { date, commit, solo, silka, markdown };
}

/** worktrees base folder of the run: inside allowedWorkspaces, never in% TEMP% (see report docs). */
export function benchBaseDir(repo = repoRoot) {
  return path.dirname(repo);
}

/** Temporary Worktree, detached in the commit, so that each run starts from the same code. */
export function gitWorkdir(repo = repoRoot) {
  return async (pathName, commit, task) => {
    const dir = fs.mkdtempSync(path.join(benchBaseDir(repo), `${BENCH_PREFIX}${pathName}-${task.id}-`));
    const add = spawnSync('git', ['worktree', 'add', '--detach', dir, commit], { cwd: repo, encoding: 'utf8' });
    if (add.status !== 0) throw new Error(`worktree could not be created: ${add.stderr}`);
    const cleanup = async () => {
      removeWorktree(repo, dir);
    };
    return { dir, cleanup };
  };
}

/** Remove a worktree from the run and its folder. Just delete routes with the prefix of the run. */
export function removeWorktree(repo, dir) {
  if (path.basename(dir).startsWith(BENCH_PREFIX)) {
    spawnSync('git', ['worktree', 'remove', '--force', dir], { cwd: repo, encoding: 'utf8' });
    const left = removeDirIfPossible(dir);
    spawnSync('git', ['worktree', 'prune'], { cwd: repo, encoding: 'utf8' });
    if (!left) console.error(`${dir} could not be deleted: it is in use. Hand it off when you close the process that uses it.`);
    return left;
  }
  return true;
}

/** Delete a folder from the run. Return false if Windows has it in use (not released). */
function removeDirIfPossible(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    return true;
  } catch {
    return !fs.existsSync(dir);
  }
}

/** Real Runner: `claude -p` with JSON output (use reported by the supplier). */
export function claudeRunner({ model, silka = false } = {}) {
  return async (task, { workdir, commit }) => {
    const prompt = `${task.title}.\nAlcance: ${task.alcance}\nEntregable: ${task.entregable}`;
    const args = ['-p', '--output-format', 'json'];
    if (model) args.push('--model', model);
    if (silka) args.push('--append-system-prompt', SILKA_HINT);
    const run = spawnSync('claude', args, { cwd: workdir, input: prompt, encoding: 'utf8', shell: true, maxBuffer: 64 * 1024 * 1024 });
    const check = spawnSync(task.verify, { cwd: workdir, encoding: 'utf8', shell: true });
    const diff = spawnSync('git', ['diff', '--name-only', commit], { cwd: workdir, encoding: 'utf8' });
    const changedFiles = diff.status === 0 ? diff.stdout.split(/\r?\n/).filter(Boolean) : null;
    // The quality of repairs and breakages when mixing is not yet recorded in this runner: it is left in data.
    return { stdout: run.stdout || '', verify: check.status === 0, firstPass: null, repairs: null, mergeBroke: null, changedFiles };
  };
}

/** Count the different calls to silka_execute in the flow of `opencode run --format json`. */
export function countSilkaCalls(stdout) {
  const ids = new Set();
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    if (!line.trim().startsWith('{') || !line.includes('silka_execute')) continue;
    try {
      const event = JSON.parse(line);
      if (event.type === 'tool_use' && /silka_execute/.test(JSON.stringify(event.part ?? {}))) {
        ids.add(event.part?.id ?? ids.size);
      }
    } catch {
      // line that is not JSON: does not count
    }
  }
  return ids.size;
}

/**
 * Config isolated for the road alone: a XDG_CONFIG_HOME own with a opencode.json without MCP.
 * This does not load the MCP agent-rack, codegraph, unityMCP, or the global AGENTS.md of the user's config.
 * The road only runs with `--standalone` (verified: that mode does not load MCP and writes in the cwd).
 */
export function isolatedOpencodeConfig() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `${BENCH_PREFIX}cfg-`));
  fs.mkdirSync(path.join(root, 'opencode'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'opencode', 'opencode.json'),
    `${JSON.stringify({ $schema: 'https://opencode.ai/config.json', mcp: {} }, null, 2)}\n`,
    'utf8',
  );
  return root;
}

/**
 * `opencode run` command for each road. Only: `--standalone` with isolated config (without MCP).
 * With Silka: the service in the background, because only there is the MCP agent-rack; that way
 * load the overall user config (agent-rack, codegraph, unityMCP and AGENTS.md). This asymmetry is stated in the report.
 */
export function opencodeInvocation({ model, silka = false, title, prompt, configDir }) {
  // A single line and runaway quotes: the prompt travels as a shell argument.
  const line = prompt.replace(/\s+/g, ' ').replace(/"/g, '\\"');
  const standalone = silka ? '' : '--standalone ';
  const cmd = `opencode run --format json --auto ${standalone}--title "${title}" -m ${model} "${line}"`;
  const env = silka || !configDir ? { ...process.env } : { ...process.env, XDG_CONFIG_HOME: configDir };
  return { cmd, env, mode: silka ? 'servicio-global' : 'standalone-config-aislada' };
}

/**
 * OpenCode Runner. Use comes from the supplier's step _ end events (opencodeUsageFromJsonl);
 * It is never estimated. It runs with cwd = worktree of the task. On the way with Silka are counted the
 * Silka _ execution calls: If they are zero, that run did not use Silka.
 */
export function opencodeRunner({ model, silka = false } = {}) {
  return async (task, { workdir, commit }) => {
    const base = `${task.title}. Alcance: ${task.alcance} Entregable: ${task.entregable}`;
    const prompt = silka ? `${base} ${opencodeSilkaHint(workdir, model)}` : base;
    const configDir = silka ? null : isolatedOpencodeConfig();
    try {
      const inv = opencodeInvocation({
        model,
        silka,
        title: `bench-${task.id}-${silka ? 'silka' : 'solo'}`,
        prompt,
        configDir,
      });
      const run = await runProcess(inv.cmd, { cwd: workdir, env: inv.env, timeoutMs: OPENCODE_TIMEOUT_MS });
      const check = spawnSync(task.verify, { cwd: workdir, encoding: 'utf8', shell: true });
      const diff = spawnSync('git', ['diff', '--name-only', commit], { cwd: workdir, encoding: 'utf8' });
      const changedFiles = diff.status === 0 ? diff.stdout.split(/\r?\n/).filter(Boolean) : null;
      const stdout = run.stdout || '';
      return {
        stdout,
        timedOut: run.timedOut,
        mode: inv.mode,
        usage: opencodeUsageFromJsonl(stdout),
        silkaCalls: silka ? countSilkaCalls(stdout) : 0,
        verify: check.status === 0,
        firstPass: null,
        repairs: null,
        mergeBroke: null,
        changedFiles,
      };
    } finally {
      if (configDir) fs.rmSync(configDir, { recursive: true, force: true });
    }
  };
}

function gitClean(cwd) {
  const r = spawnSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' });
  return r.status === 0 && r.stdout.trim() === '';
}

/** Checkout main folder (not the current worktree): where agent-rack.config.json lives. */
export function mainCheckoutRoot(repo = repoRoot) {
  const common = gitOut(['rev-parse', '--path-format=absolute', '--git-common-dir'], repo);
  return common ? path.dirname(common.trim()) : repo;
}

function sha256File(file) {
  return fs.existsSync(file) ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : null;
}

/**
 * Deletes previous run remains: silka-benz- * folders in% TEMP% and worktrees with prefix
 * in the base folder. Never touch anything that doesn't start with the prefix.
 */
export function sweepBenchLeftovers(repo = repoRoot) {
  let removed = 0;
  for (const dir of [os.tmpdir(), benchBaseDir(repo)]) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names.filter((n) => n.startsWith(BENCH_PREFIX))) {
      const full = path.join(dir, name);
      // If the folder is a registered worktree, git removes it and stops having it on its list.
      spawnSync('git', ['worktree', 'remove', '--force', full], { cwd: repo, encoding: 'utf8' });
      if (removeDirIfPossible(full)) removed += 1;
    }
  }
  spawnSync('git', ['worktree', 'prune'], { cwd: repo, encoding: 'utf8' });
  return removed;
}

function arg(name, legacy = name) {
  const i = process.argv.findIndex((value) => value === name || value === legacy);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(USAGE);
    return 0;
  }
  const { tasks, hash } = loadTasks();
  const models = { solo: arg('--standalone-model', '--modelo-solo'), silka: arg('--silka-model', '--modelo-silka') };
  const proveedor = arg('--provider', '--proveedor') ?? 'claude';
  if (proveedor !== 'claude' && proveedor !== 'opencode') {
    console.error(`--provider must be claude or opencode; received "${proveedor}".`);
    return 1;
  }
  const commit = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).stdout.trim();
  if (!process.argv.some((value) => value === '--confirm-spend' || value === '--confirmar-gasto')) {
    console.log(`Plan: ${tasks.length} tasks in two modes from ${commit.slice(0, 12)} (task file ${hash.slice(0, 12)}).`);
    console.log(`Provider: ${proveedor}. A run uses real provider quota. Rerun with --confirm-spend to execute.`);
    return 2;
  }
  if (proveedor === 'opencode' && (!models.solo || !models.silka)) {
    console.error('With --provider opencode, set --standalone-model and --silka-model to provider/model IDs.');
    return 1;
  }
  if (!gitClean(repoRoot)) {
    console.error('The worktree is not clean. Start the benchmark from a commit.');
    return 1;
  }
  // The user's config should not be changed by running the Benchmark (before it was added time routes).
  const userConfig = path.join(mainCheckoutRoot(repoRoot), 'agent-rack.config.json');
  const configBefore = sha256File(userConfig);
  const leftovers = sweepBenchLeftovers(repoRoot);
  if (leftovers > 0) console.log(`Removed leftover benchmark artifacts: ${leftovers}.`);
  const procsBefore = countOpencodeProcesses();

  const extraLimits =
    proveedor === 'opencode'
      ? [
          'Camino solo: `opencode run --standalone` con config aislada (XDG_CONFIG_HOME propio, sin MCP y sin AGENTS.md global). Verificado: no carga ningún MCP.',
          'Camino con Silka: servicio en segundo plano de opencode, porque solo ahí se alcanza el MCP agent-rack. Carga la config global del usuario (agent-rack, codegraph, unityMCP y AGENTS.md). Ese camino tiene más definiciones y reglas en contexto: la comparación está sesgada contra Silka y el ahorro real sería algo mayor.',
        ]
      : [];
  const runners =
    proveedor === 'opencode'
      ? { solo: opencodeRunner({ model: models.solo }), silka: opencodeRunner({ model: models.silka, silka: true }) }
      : { solo: claudeRunner({ model: models.solo }), silka: claudeRunner({ model: models.silka, silka: true }) };
  let result;
  try {
    result = await runBenchmark({
      commit,
      tasks,
      tasksHash: hash,
      models,
      runners,
      workdirFor: gitWorkdir(repoRoot),
      extraLimits,
      repo: repoRoot,
    });
  } finally {
    sweepBenchLeftovers(repoRoot);
    const procsAfter = countOpencodeProcesses();
    if (procsBefore != null && procsAfter != null) console.log(`opencode.exe processes: ${procsBefore} before and ${procsAfter} after (including the background service).`);
  }
  if (sha256File(userConfig) !== configBefore) {
    console.error(`User configuration changed during the run (${userConfig}). Review it before relying on the report.`);
    return 1;
  }
  const file = writeReport(REPORTS_DIR, result.date, result.markdown);
  console.log(`Informe: ${file}`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; }, (err) => { console.error(err.message); process.exitCode = 1; });
}

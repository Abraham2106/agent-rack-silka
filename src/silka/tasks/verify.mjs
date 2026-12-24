import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { silkaError } from '../codemode/errors.mjs';
import { harnessFreeEnv } from '../hub-config.mjs';
import { redactSecrets } from '../redact.mjs';
import { escapeAgentText } from '../review/escape.mjs';
import { writeTaskLog } from './log-store.mjs';
import { expandCommand, shellInvocation } from './recipe.mjs';

/**
 * Run a shell command in cwd (verify / accept.cmd).
 * Windows uses windowsVerbatimArguments so that cmd.exe does not break internal quotes.
 * With `shell` (workspace recipe) use that shell and expand `${NAME}` with `env` before release.
 */
// SECFIX F4: command typing lives at this spawn seam so every caller
// (verify funnel, archive path in workspace.mjs, direct callers) gets the
// typed E_TASK_INVALID instead of a raw ERR_INVALID_ARG_VALUE from
// spawnSync or a silently mangled non-string.
/** @param {unknown} cmd @returns {void} */
function assertShellCommandString(cmd) {
  if (typeof cmd !== 'string') throw silkaError('E_TASK_INVALID', 'Command must be a string.');
  if (cmd.includes('\0')) throw silkaError('E_TASK_INVALID', 'Command must not contain null bytes.');
}

/** @typedef {{ timeoutMs?: number, env?: Record<string, string>, shell?: string | null }} ShellCommandOptions */
/** @typedef {{ kind: string, cmd: string, exitCode: number | null, durationMs: number, ok: boolean, ref: string }} VerifyEvidenceItem */
/** @typedef {{ ok: boolean, log: string, items?: VerifyEvidenceItem[], verifyRef?: string, setupRef?: string }} VerifyResult */

/**
 * @param {string} cwd @param {string} cmd @param {ShellCommandOptions} [options]
 * @returns {import('node:child_process').SpawnSyncReturns<string>}
 */
export function spawnShellCommand(cwd, cmd, { timeoutMs = 120_000, env = {}, shell = null } = {}) {
  assertShellCommandString(cmd);
  const started = Date.now();
  const mergedEnv = { ...harnessFreeEnv(process.env), ...env };
  if (shell) {
    const expanded = expandCommand(cmd, env);
    assertShellCommandString(expanded);
    const inv = shellInvocation(shell, expanded);
    return spawnSync(inv.file, inv.args, {
      cwd,
      encoding: 'utf8',
      timeout: Math.max(1000, timeoutMs - (Date.now() - started)),
      env: mergedEnv,
      windowsHide: true,
      windowsVerbatimArguments: inv.verbatim,
      maxBuffer: 8 * 1024 * 1024,
    });
  }
  if (process.platform === 'win32') {
    return spawnSync('cmd.exe', ['/d', '/s', '/c', `"${cmd}"`], {
      cwd,
      encoding: 'utf8',
      timeout: Math.max(1000, timeoutMs - (Date.now() - started)),
      env: mergedEnv,
      windowsHide: true,
      windowsVerbatimArguments: true,
      maxBuffer: 8 * 1024 * 1024,
    });
  }
  return spawnSync('sh', ['-c', cmd], {
    cwd,
    encoding: 'utf8',
    timeout: Math.max(1000, timeoutMs - (Date.now() - started)),
    env: mergedEnv,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
}

// SEC-07: execute declared commands, never suggestions from an agent.
/**
 * @param {string} cwd @param {readonly unknown[] | null | undefined} commands
 * @param {ShellCommandOptions} [options] @param {{ repoRoot: string, taskId: string, kind: string }} [record]
 * @returns {VerifyResult}
 */
function runCommands(cwd, commands, options, record) {
  const blocks = [], items = [];
  let ok = true;
  for (const cmd of commands || []) {
    // A command is a shell string: reject non-strings and NUL bytes typed
    // here instead of letting spawnSync throw a raw ERR_INVALID_ARG_VALUE.
    if (typeof cmd !== 'string') throw silkaError('E_TASK_INVALID', 'Verify command must be a string.');
    if (cmd.includes('\0')) throw silkaError('E_TASK_INVALID', 'Verify command must not contain null bytes.');
    const started = record ? Date.now() : 0;
    const r = spawnShellCommand(cwd, cmd, options);
    const durationMs = record ? Date.now() - started : 0;
    const block = [`$ ${cmd}`, `exit: ${r.status ?? '?'}`, String(r.stdout || ''), String(r.stderr || '')].join('\n');
    blocks.push(block);
    ok = r.status === 0;
    if (record) {
      const { repoRoot, taskId, kind } = record;
      const ref = writeTaskLog(repoRoot, taskId, kind + '-' + items.length, block);
      items.push({ kind, cmd, exitCode: r.status ?? null, durationMs, ok, ref });
    }
    if (!ok) break;
  }
  const log = blocks.join('\n---\n');
  if (!record) return { ok, log };
  const { repoRoot, taskId, kind } = record;
  return { ok, items, [kind + 'Ref']: writeTaskLog(repoRoot, taskId, kind, log), log };
}

/**
 * @param {string} cwd @param {readonly string[]} commands @param {ShellCommandOptions} [options]
 * @returns {VerifyResult}
 */
export function runVerifyCommands(cwd, commands, options) {
  return runCommands(cwd, commands, options);
}

/**
 * @param {string} repoRoot @param {string} taskId @param {string} cwd @param {readonly string[]} commands
 * @param {ShellCommandOptions} [options] @returns {VerifyResult}
 */
export function runVerifyWithEvidence(repoRoot, taskId, cwd, commands, options) {
  return runCommands(cwd, commands, options, { repoRoot, taskId, kind: 'verify' });
}

/**
 * @param {string} repoRoot @param {string} taskId @param {string} cwd @param {readonly string[]} commands
 * @param {ShellCommandOptions} [options] @returns {VerifyResult}
 */
export function runSetupCommands(repoRoot, taskId, cwd, commands, options) {
  return runCommands(cwd, commands, options, { repoRoot, taskId, kind: 'setup' });
}

/** @param {string[] | null | undefined} commands @param {{ allowNoVerify?: boolean }} [options] @returns {string[]} */
export function assertVerifyDeclared(commands, { allowNoVerify } = {}) {
  if (allowNoVerify) return commands || [];
  if (!Array.isArray(commands) || !commands.length) throw silkaError('E_TASK_INVALID', 'Verify has no commands.');
  return commands;
}
const nodeCheckRunner = fileURLToPath(new URL('./node-check-runner.mjs', import.meta.url));
/** @type {Record<number, { outcome: string, reason?: string }>} */
const nodeCheckVerdicts = {
  0: { outcome: 'passed' }, 1: { outcome: 'failed' },
  2: { outcome: 'not_run', reason: 'no-tests' }, 3: { outcome: 'not_run', reason: 'incomplete-run' },
};

/** The delivery runs inside these tests, so what they print is data: one line, short and without secrets. @param {unknown} text @param {number} room */
const said = (text, room) => redactSecrets(escapeAgentText(text)).replace(/[\p{Cc}\s]+/gu, ' ').trim().slice(0, room);

/**
 * The first tests that failed. Their words help to correct the delivery and never decide the outcome.
 * @param {string} line @returns {CheckFailure[]}
 */
function failuresOf(line) {
  if (!line) return [];
  return /** @type {CheckFailure[]} */ (JSON.parse(line)).slice(0, 3).map(f => ({ file: f.file, test: said(f.test, 100), error: said(f.error, 200) }));
}

/** What was running when the time ended. @param {string} started one line for each test that began @returns {CheckFailure[]} */
function unfinished(started) {
  const last = started.trimEnd().split('\n').filter(line => line.startsWith('{"file":')).at(-1);
  return last ? failuresOf(JSON.stringify([{ ...JSON.parse(last), error: 'did not end before the time of the check did' }])) : [];
}

/**
 * @typedef {{ file: string, test: string, error: string }} CheckFailure
 * @typedef {{ command: string[] | null, exitCode: number | null, testsRun: number, outputHash: string | null }} NodeCheckAudit
 * @param {string} cwd @param {string[]} files @param {number} [timeoutMs]
 * @returns {{ outcome: string, reason?: string, failures?: CheckFailure[], moreFailures?: number } & NodeCheckAudit}
 */
export function runNodeChecks(cwd, files, timeoutMs = 120_000) {
  // Do not forward provider tokens, hub configuration or Node preload flags. The folders of the
  // installed programs stay: without them, code that looks for a browser the normal way was refused.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(?:PATH|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|PROGRAMFILES|PROGRAMFILES\(X86\)|LOCALAPPDATA|TEMP|TMP|TMPDIR|LANG|LC_ALL)$/i.test(key)));
  const r = spawnSync(process.execPath, [nodeCheckRunner, ...files], {
    cwd, env, windowsHide: true, encoding: 'utf8', timeout: timeoutMs,
  });
  const output = r.stdout ?? '';
  // Slow tests or a busy machine: that says nothing about the delivery, only that it needs more time.
  const late = /** @type {NodeJS.ErrnoException | undefined} */ (r.error)?.code === 'ETIMEDOUT';
  const [report, failed = ''] = output.split('\n');
  const audit = { command: [process.execPath, nodeCheckRunner, ...files], exitCode: r.status,
    testsRun: 0, outputHash: createHash('sha256').update(failed ? report + '\n' : output).digest('hex') };
  try {
    const { exitCode, files: ran } = /** @type {{ exitCode: number, files: { tests: number, passed: number }[] }} */ (JSON.parse(report ?? ''));
    const verdict = nodeCheckVerdicts[exitCode];
    // The report and the exit code must agree; a runner cut short has neither.
    if (!r.error && verdict && exitCode === r.status) {
      const failures = failuresOf(failed);
      // Whoever corrects has to know that these are not all.
      const more = failures.length ? ran.reduce((sum, f) => sum + Math.max(0, f.tests - f.passed), 0) - failures.length : 0;
      return { ...verdict, ...(failures.length ? { failures } : {}), ...(more > 0 ? { moreFailures: more } : {}), ...audit, testsRun: ran.reduce((sum, f) => sum + f.tests, 0) };
    }
  } catch { /* no usable report */ }
  const hung = late ? unfinished(r.stderr ?? '') : [];
  return { outcome: 'not_run', reason: late ? 'timeout' : 'runner-error', ...(hung.length ? { failures: hung } : {}), ...audit };
}

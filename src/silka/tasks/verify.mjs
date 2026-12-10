import { spawnSync } from 'node:child_process';
import { silkaError } from '../codemode/errors.mjs';
import { harnessFreeEnv } from '../hub.mjs';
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
function assertShellCommandString(cmd) {
  if (typeof cmd !== 'string') {
    throw silkaError('E_TASK_INVALID', 'Command must be a string.');
  }
  if (cmd.includes('\0')) {
    throw silkaError('E_TASK_INVALID', 'Command must not contain null bytes.');
  }
}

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
function runCommands(cwd, commands, options, record) {
  const blocks = [], items = [];
  let ok = true;
  for (const cmd of commands || []) {
    // A command is a shell string: reject non-strings and NUL bytes typed
    // here instead of letting spawnSync throw a raw ERR_INVALID_ARG_VALUE.
    if (typeof cmd !== 'string') {
      throw silkaError('E_TASK_INVALID', 'Verify command must be a string.');
    }
    if (cmd.includes('\0')) {
      throw silkaError('E_TASK_INVALID', 'Verify command must not contain null bytes.');
    }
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

export function runVerifyCommands(cwd, commands, options) {
  return runCommands(cwd, commands, options);
}

export function runVerifyWithEvidence(repoRoot, taskId, cwd, commands, options) {
  return runCommands(cwd, commands, options, { repoRoot, taskId, kind: 'verify' });
}

export function runSetupCommands(repoRoot, taskId, cwd, commands, options) {
  return runCommands(cwd, commands, options, { repoRoot, taskId, kind: 'setup' });
}

export function assertVerifyDeclared(commands, { allowNoVerify } = {}) {
  if (allowNoVerify) return commands || [];
  if (!Array.isArray(commands) || !commands.length) {
    throw silkaError('E_TASK_INVALID', 'Verify has no commands.');
  }
  return commands;
}
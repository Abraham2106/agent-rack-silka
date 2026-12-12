// OpenCode launcher for the evals, compatible with Windows.
//
// `spawnSync('opencode')` fails in Windows (ENOENT; with .cmd, EINVAL) because opencode is a shim.
// The prompt travels by stdin with shell, and if time is over, the process tree is closed by the PID.
// from Windows that gives Node (never with PIDs of `ps`).

import { spawn, spawnSync } from 'node:child_process';

export const DEFAULT_TIMEOUT_MS = 180_000;

/**
 * @typedef {{ tokens_entrada: number, tokens_salida: number, usd: number }} TokenUsage
 * @typedef {{ texto: string, uso: TokenUsage | null }} OpenCodeOutput
 * @typedef {{ stdout: string, texto: string, uso: TokenUsage | null }} OpenCodeRunResult
 * @typedef {{ modelo?: string, tiempoMs?: number }} RunOpenCodeOptions
 */

/**
 * Close the process tree of a PID. Return true if taskkill did it.
 * @param {number | undefined} pid
 * @returns {boolean}
 */
function stopProcessTree(pid) {
  if (!pid) return false;
  if (process.platform === 'win32') {
    return spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }).status === 0;
  }
  try {
    process.kill(-pid, 'SIGKILL');
    return true;
  } catch {
    return false;
  }
}

/**
 * Interprets JSON output from `opencode run --format json`: text in `part.text` of `text` events,
 * and usage in `part.tokens` / `part.cost` of the `step_finish`. If there is none, return null (no data).
 * @param {unknown} stdout
 * @returns {OpenCodeOutput}
 */
export function parseOpenCodeOutput(stdout) {
  let text = '';
  let stepsWithUsage = 0;
  const usage = { tokens_entrada: 0, tokens_salida: 0, usd: 0 };
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    const part = ev?.part ?? {};
    if (ev?.type === 'text' && typeof part.text === 'string') text += part.text;
    if (ev?.type === 'step_finish' && part.tokens) {
      stepsWithUsage += 1;
      const t = part.tokens;
      const c = t.cache ?? {};
      usage.tokens_entrada += (t.input ?? 0) + (c.read ?? 0) + (c.write ?? 0);
      usage.tokens_salida += (t.output ?? 0) + (t.reasoning ?? 0);
      usage.usd += part.cost ?? 0;
    }
  }
  return { texto: text, uso: stepsWithUsage ? usage : null };
}

/**
 * Run OpenCode with a prompt and return {stdout, text, use}.
 * if it comes out with a code other than zero or if time is over (in that case it closes the process tree).
 * @param {unknown} prompt
 * @param {RunOpenCodeOptions} [options]
 * @returns {Promise<OpenCodeRunResult>}
 */
export function runOpenCode(prompt, { modelo: model, tiempoMs: timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const command = `opencode run --format json --standalone --model ${model}`;
    const child = spawn(command, { shell: true, windowsHide: true });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      stopProcessTree(child.pid);
    }, timeoutMs);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`opencode failed to launch: ${e.message}`));
    });
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error(`opencode overcame time (${timeoutMs} ms) and closed its process tree`));
      if (exitCode !== 0) {
        const missingBinary = /not recognized|no se reconoce|not found/i.test(stderr);
        return reject(new Error(missingBinary ? 'opencode is not in the PATH; use --modelo fake' : `opencode was released with ${exitCode} code: ${stderr.slice(0, 200)}`));
      }
      resolve({ stdout, ...parseOpenCodeOutput(stdout) });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(String(prompt));
  });
}

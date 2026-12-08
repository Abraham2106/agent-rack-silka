// Bounded wait for a spawned hub to accept an authenticated MCP probe.
//
// The waiter only retries the probe: it never respawns anything and never
// sleeps for a fixed "should be ready by now" duration. The process state is
// checked before the first probe, after each failed probe, at the top of
// every iteration (where no new attempt is launched at/after the deadline),
// and polled while a probe is in flight, so a hub that dies — wrapper or
// grandchild — fails immediately instead of burning the whole deadline.
// Diagnostics are scrubbed before they reach an error: callers pass the
// current secret(s) (a value, a list, or a function returning either) and
// the raw probe error is never attached as `cause`.

import fs from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { sseTransportInit } from 'agent-rack/dist/security/auth.js';
import { readProcessStartMs } from '../src/silka/lock.mjs';

export const HUB_EXITED_CODE = 'E_HUB_EXITED';
export const HUB_READY_TIMEOUT_CODE = 'E_HUB_READY_TIMEOUT';
export const HUB_PROBE_FAILED_CODE = 'E_HUB_PROBE_FAILED';

const REDACTED = '[REDACTED]';

export class HubReadyError extends Error {
  constructor(message, { code, attempts = 0, elapsedMs = 0, exit = null, lastError = null, lines = [], timeoutMs = null } = {}) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.attempts = attempts;
    this.elapsedMs = elapsedMs;
    this.exit = exit;
    this.lastError = lastError;
    this.lines = lines;
    this.timeoutMs = timeoutMs;
  }
}

export class HubExitedError extends HubReadyError {
  constructor(message, options = {}) {
    super(message, { ...options, code: HUB_EXITED_CODE });
  }
}

export class HubReadyTimeoutError extends HubReadyError {
  constructor(message, options = {}) {
    super(message, { ...options, code: HUB_READY_TIMEOUT_CODE });
  }
}

export class HubProbeFailedError extends HubReadyError {
  constructor(message, options = {}) {
    super(message, { ...options, code: HUB_PROBE_FAILED_CODE });
  }
}

export const HubNonRetryableError = HubProbeFailedError;

function resolveSecrets(secrets) {
  let value = secrets;
  if (typeof value === 'function') {
    try { value = value(); } catch { value = undefined; }
  }
  if (typeof value === 'string') return value ? [value] : [];
  if (value && typeof value[Symbol.iterator] === 'function') {
    return [...value].filter((secret) => typeof secret === 'string' && secret.length > 0);
  }
  return [];
}

/**
 * Redacts known secrets and Authorization/Bearer/token-shaped values from a
 * diagnostic string. Accepts `{ secrets }` or the secrets directly.
 */
export function scrubText(text, options = {}) {
  const secrets = resolveSecrets(
    options && typeof options === 'object' && !Array.isArray(options) && 'secrets' in options
      ? options.secrets
      : options,
  );
  let out = text == null ? '' : String(text);
  // Longest first so a short secret cannot partially survive inside a longer one.
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    out = out.split(secret).join(REDACTED);
  }
  out = out.replace(/Authorization\s*[:=]\s*(?:Bearer\s+)?[^\s,;]+/gi, `Authorization: ${REDACTED}`);
  out = out.replace(/\bBearer\s+[^\s,;]+/gi, `Bearer ${REDACTED}`);
  out = out.replace(
    /((?:x-agent-rack-token|api[-_]?key|token|secret|password)(?:["']?\s*[:=]\s*["']?))(?:\[REDACTED\]|[^\s"',;]+)/gi,
    `$1${REDACTED}`,
  );
  return out;
}

/**
 * Last `maxLines` non-empty lines of `text`, scrubbed and truncated to
 * `maxLineLength` characters each. `text` may be a string or a list of lines.
 */
export function briefLines(text, { secrets, maxLines = 8, maxLineLength = 200 } = {}) {
  const limit = Number.isFinite(maxLines) ? Math.max(0, Math.floor(maxLines)) : 8;
  const length = Number.isFinite(maxLineLength) ? Math.max(0, Math.floor(maxLineLength)) : 200;
  if (limit === 0) return [];
  const raw = Array.isArray(text) ? text.join('\n') : (text == null ? '' : String(text));
  return raw
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .slice(-limit)
    .map((line) => scrubText(line, { secrets }).slice(0, length));
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeExit(value) {
  if (!value) return null;
  if (value === true) return { code: null, signal: null, pid: null };
  if (typeof value === 'object') {
    return {
      code: value.code ?? value.exitCode ?? null,
      signal: value.signal ?? value.signalCode ?? null,
      pid: value.pid ?? null,
    };
  }
  return null;
}

function probeTimeoutError() {
  const err = new Error('hub readiness probe timed out');
  err.code = 'E_HUB_PROBE_TIMEOUT';
  return err;
}

function defaultPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

// readProcessStartMs spawns PowerShell on Windows; cache per pid (a process
// start time is immutable, and the waiter polls this on a short interval).
const processStartCache = new Map();
function defaultProcessStartMs(pid) {
  if (pid === process.pid) return Math.round(Date.now() - process.uptime() * 1000);
  if (!processStartCache.has(pid)) {
    let started = null;
    try { started = readProcessStartMs(pid); } catch { started = null; }
    processStartCache.set(pid, Number.isFinite(started) ? started : null);
  }
  return processStartCache.get(pid);
}

/**
 * Detects a dead grandchild (the agent-rack process behind a live wrapper
 * hub) from its runtime token file, mirroring `runtimeAlive` in
 * src/silka/hub.mjs: alive iff the pid exists and (its start is unknown, or
 * started <= created+5s and created-started <= 600s). Returns `{code,
 * signal, pid}` when the recorded process is gone or not the process that
 * wrote the file; `null` while alive or when the file/pid is unreadable.
 */
export function exitedFromRuntimeFileSync(tokenFile, { pidAlive = defaultPidAlive, startOf = defaultProcessStartMs } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
  } catch {
    return null;
  }
  const pid = Number(parsed?.pid);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (!pidAlive(pid)) return { code: null, signal: null, pid };
  const created = Date.parse(parsed?.createdAt);
  if (!Number.isFinite(created)) return null;
  let started = null;
  try { started = startOf(pid); } catch { started = null; }
  if (!Number.isFinite(started)) return null;
  const alive = started <= created + 5_000 && created - started <= 600_000;
  return alive ? null : { code: null, signal: null, pid };
}

function errorStatus(err) {
  return err?.status ?? err?.statusCode ?? null;
}

/**
 * Unified probe-error classification: connection failures, a
 * not-yet-published token and probe timeouts are retryable; an auth
 * rejection (401/403 anywhere in the cause chain) will not fix itself
 * while waiting. This is also the waiter's default when no `isRetryable`
 * predicate is passed.
 */
export function isRetryableHubProbeError(err) {
  const statuses = [];
  const parts = [];
  let current = err;
  for (let depth = 0; depth < 5 && current != null; depth += 1) {
    if (typeof current === 'object') {
      const status = current.status ?? current.statusCode;
      if (status != null) statuses.push(status);
      parts.push(`${current.name ?? ''} ${current.code ?? ''} ${current.message ?? ''}`);
      current = current.cause;
    } else {
      parts.push(String(current));
      current = null;
    }
  }
  if (statuses.some((status) => status === 401 || status === 403 || status === '401' || status === '403')) return false;
  return !/\b401\b|\b403\b|\bunauthorized\b|\bforbidden\b/i.test(parts.join(' '));
}

/** Backwards-compatible alias for the unified classifier. */
export function isRetryableHubError(err) {
  return isRetryableHubProbeError(err);
}

function describeProbeError(err) {
  if (err instanceof Error) {
    const tag = err.code ?? errorStatus(err);
    const head = tag == null || tag === '' ? '' : `[${tag}] `;
    return `${head}${err.message}`;
  }
  return err == null ? '' : String(err);
}

function assertPositiveFinite(name, value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be a finite positive number (got ${String(value)})`);
  }
}

/**
 * One authenticated MCP probe attempt against `url`: connect + listTools
 * must together fit in `min(budgetMs, remainingMs)` (when `remainingMs` is
 * given). The SDK timeout only covers the initialize request — connect()
 * awaits transport.start() and the initialized notification without one —
 * so the whole attempt races a budget timer that closes client/transport
 * to unblock a hung start, then rejects `E_HUB_PROBE_TIMEOUT`.
 * `remainingForCall()` keeps the SDK timeouts inside that same budget.
 * `makeClient`/`makeTransport` are injectable for tests; the defaults are
 * the real SDK client/transport with `sseTransportInit(token)`.
 */
export async function probeAuthenticatedMcp({
  url,
  token,
  budgetMs = 5_000,
  remainingMs,
  clientName = 'silka-hub-ready',
  makeClient,
  makeTransport,
} = {}) {
  if (typeof url !== 'string' || !url) throw new TypeError('url must be a non-empty string');
  if (typeof token !== 'string' || !token) throw new TypeError('token must be a non-empty string');
  assertPositiveFinite('budgetMs', budgetMs);
  if (remainingMs !== undefined
    && (typeof remainingMs !== 'number' || !Number.isFinite(remainingMs) || remainingMs < 0)) {
    throw new RangeError(`remainingMs must be a finite non-negative number (got ${String(remainingMs)})`);
  }
  const budgetTotalMs = remainingMs === undefined ? budgetMs : Math.min(budgetMs, remainingMs);
  if (budgetTotalMs <= 0) throw probeTimeoutError();

  const startedAt = Date.now();
  const remainingForCall = () => {
    const left = startedAt + budgetTotalMs - Date.now();
    if (left <= 0) throw probeTimeoutError();
    return left;
  };
  const transportInit = sseTransportInit(token);
  const client = makeClient
    ? makeClient({ name: clientName, version: '0.0.0' })
    : new Client({ name: clientName, version: '0.0.0' });
  const transport = makeTransport
    ? makeTransport(url, transportInit)
    : new SSEClientTransport(new URL(url), transportInit);
  const closeProbe = async () => {
    try { await client.close(); } catch { /* already closed */ }
    try { await transport.close(); } catch { /* already closed */ }
  };

  let budgetTimer;
  try {
    const attempt = (async () => {
      await client.connect(transport, { timeout: remainingForCall() });
      const listed = await client.listTools(undefined, { timeout: remainingForCall() });
      if (!Array.isArray(listed?.tools)) throw new Error('hub MCP probe did not return tools');
      return listed;
    })();
    attempt.catch(() => {}); // a late rejection of the losing attempt is not unhandled
    const budget = new Promise((_, reject) => {
      budgetTimer = setTimeout(() => {
        void closeProbe();
        reject(probeTimeoutError());
      }, budgetTotalMs);
    });
    budget.catch(() => {});
    return await Promise.race([attempt, budget]);
  } finally {
    clearTimeout(budgetTimer);
    await closeProbe();
  }
}

/**
 * Waits until `probe` succeeds, `isExited` reports the process died, the
 * probe fails non-retryably, or `timeoutMs` elapses. `now`/`sleep` are
 * injectable so tests can run on a fake clock with no real waiting.
 *
 * A probe that never settles is cut at the deadline by a real timer and
 * treated as a retryable `E_HUB_PROBE_TIMEOUT` probe error. `isExited` is
 * also polled (real timer, `exitPollMs` <= 250 ms by default) while a probe
 * is in flight, so a process that dies mid-probe fails `E_HUB_EXITED` at
 * once instead of when the probe settles. No new attempt is launched
 * at/after the deadline. Neither timer is unref'd: both are cleared on
 * every settlement, and an unref'd timer alone would let a standalone
 * process exit before the wait ever settles.
 *
 * Resolves `{ attempts, elapsedMs, result }` where `result` is whatever the
 * successful probe returned. Rejects with a HubReadyError subclass carrying
 * `.code`, `.attempts`, `.elapsedMs`, `.exit`, scrubbed `.lastError` and
 * scrubbed brief diagnostic `.lines`.
 */
export async function waitForHubReady({
  probe,
  isExited,
  timeoutMs = 60_000,
  intervalMs = 250,
  exitPollMs = 250,
  now = Date.now,
  sleep = defaultSleep,
  isRetryable,
  secrets,
  getStderr,
  stderr,
  getDiagnostics,
  diagnostics,
  diagnosticMaxLines = 8,
  diagnosticMaxLineLength = 200,
} = {}) {
  if (typeof probe !== 'function') throw new TypeError('probe must be a function');
  if (isExited !== undefined && typeof isExited !== 'function') throw new TypeError('isExited must be a function');
  if (typeof now !== 'function') throw new TypeError('now must be a function');
  if (typeof sleep !== 'function') throw new TypeError('sleep must be a function');
  if (isRetryable !== undefined && typeof isRetryable !== 'function') throw new TypeError('isRetryable must be a function');
  assertPositiveFinite('timeoutMs', timeoutMs);
  assertPositiveFinite('intervalMs', intervalMs);
  assertPositiveFinite('exitPollMs', exitPollMs);

  const start = now();
  const deadline = start + timeoutMs;
  let attempts = 0;
  let lastErrorRaw = '';

  const readExit = () => {
    if (typeof isExited !== 'function') return null;
    try { return normalizeExit(isExited()); } catch { return null; }
  };
  const scrubbedLastError = () => {
    const scrubbed = scrubText(lastErrorRaw, { secrets: resolveSecrets(secrets) });
    return scrubbed.length > 500 ? scrubbed.slice(0, 500) : scrubbed;
  };
  const diagnosticLines = () => {
    let raw;
    try {
      if (typeof getStderr === 'function') raw = getStderr();
      else if (typeof getDiagnostics === 'function') raw = getDiagnostics();
      else if (typeof diagnostics === 'function') raw = diagnostics();
      else raw = getStderr ?? getDiagnostics ?? diagnostics ?? stderr ?? '';
    } catch {
      raw = '';
    }
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) raw = raw.stderr ?? raw.lines ?? raw.text ?? '';
    return briefLines(raw, {
      secrets: resolveSecrets(secrets),
      maxLines: diagnosticMaxLines,
      maxLineLength: diagnosticMaxLineLength,
    });
  };
  const suffix = () => {
    const parts = [];
    const last = scrubbedLastError();
    if (last) parts.push(`Last probe error: ${last}`);
    const lines = diagnosticLines();
    if (lines.length > 0) parts.push(`Hub stderr (last ${lines.length} lines):\n${lines.join('\n')}`);
    return { parts, lines };
  };
  const failExited = (exit) => {
    const elapsedMs = now() - start;
    const { parts, lines } = suffix();
    const message = [
      `Isolated hub exited before becoming ready (code=${exit.code ?? '-'}, signal=${exit.signal ?? '-'}, pid=${exit.pid ?? '-'}, attempts=${attempts}, elapsedMs=${elapsedMs}, timeoutMs=${timeoutMs})`,
      ...parts,
    ].join('\n');
    return new HubExitedError(message, {
      attempts, elapsedMs, exit, lastError: scrubbedLastError() || null, lines, timeoutMs,
    });
  };
  const failTimeout = (exit) => {
    const elapsedMs = now() - start;
    const { parts, lines } = suffix();
    const message = [
      `Isolated hub did not become ready within ${timeoutMs} ms (attempts=${attempts}, elapsedMs=${elapsedMs}, deadlineMs=${timeoutMs})`,
      ...parts,
    ].join('\n');
    return new HubReadyTimeoutError(message, {
      attempts, elapsedMs, exit: exit ?? null, lastError: scrubbedLastError() || null, lines, timeoutMs,
    });
  };
  const failProbe = (exit) => {
    const elapsedMs = now() - start;
    const { parts, lines } = suffix();
    const message = [
      `Isolated hub probe failed with a non-retryable error (attempts=${attempts}, elapsedMs=${elapsedMs}, timeoutMs=${timeoutMs})`,
      ...parts,
    ].join('\n');
    return new HubProbeFailedError(message, {
      attempts, elapsedMs, exit: exit ?? null, lastError: scrubbedLastError() || null, lines, timeoutMs,
    });
  };

  while (true) {
    const exitedBefore = readExit();
    if (exitedBefore) throw failExited(exitedBefore);
    // No new attempt at/after the deadline: a probe that would only answer
    // exactly at the deadline still reads as a timeout.
    if (attempts > 0 && now() >= deadline) throw failTimeout(readExit());

    attempts += 1;
    const atAttempt = now();
    let result;
    // Hard deadline: a probe that never settles (and ignores remainingMs)
    // must not outlive the waiter's own deadline. The real timer only races
    // the probe; with an injected fake clock the probe settles instantly and
    // the timer is always cleared before it can fire. Neither timer is
    // unref'd (a standalone process would exit before settling); both are
    // cleared on every settlement instead. While the probe is in flight,
    // isExited is polled on a real timer so a mid-probe death is reported
    // at once rather than when the probe settles or its budget expires.
    let probeTimedOut = false;
    let hardTimer;
    let exitTimer;
    const probePromise = (async () => probe({
      attempt: attempts,
      attempts,
      elapsedMs: atAttempt - start,
      remainingMs: Math.max(0, deadline - atAttempt),
      timeoutMs,
    }))();
    probePromise.catch(() => {}); // a late rejection of the losing probe is not unhandled
    const hardDeadline = new Promise((_, reject) => {
      hardTimer = setTimeout(() => {
        probeTimedOut = true;
        reject(probeTimeoutError());
      }, Math.max(0, deadline - atAttempt));
    });
    hardDeadline.catch(() => {});
    const exitedInFlight = new Promise((resolve) => {
      if (typeof isExited !== 'function') return;
      const poll = () => {
        const exit = readExit();
        if (exit) { resolve(exit); return; }
        exitTimer = setTimeout(poll, exitPollMs);
      };
      exitTimer = setTimeout(poll, exitPollMs);
    });
    const exitDuringProbe = exitedInFlight.then((exit) => {
      const err = new Error('hub exited during probe');
      err.code = 'E_HUB_EXITED_DURING_PROBE';
      err.exit = exit;
      throw err;
    });
    exitDuringProbe.catch(() => {});
    try {
      result = await Promise.race([probePromise, hardDeadline, exitDuringProbe]);
    } catch (err) {
      clearTimeout(hardTimer);
      clearTimeout(exitTimer);
      if (err?.code === 'E_HUB_EXITED_DURING_PROBE') {
        lastErrorRaw = describeProbeError(err);
        throw failExited(err.exit ?? readExit() ?? { code: null, signal: null, pid: null });
      }
      lastErrorRaw = describeProbeError(err);

      const exitedAfter = readExit();
      if (exitedAfter) throw failExited(exitedAfter);

      let retryable;
      if (probeTimedOut) {
        retryable = true;
      } else if (typeof isRetryable === 'function') {
        try { retryable = await isRetryable(err); } catch { retryable = true; }
      } else {
        retryable = isRetryableHubProbeError(err);
      }
      if (!retryable) throw failProbe(readExit());

      const remainingMs = probeTimedOut ? 0 : deadline - now();
      if (remainingMs <= 0) throw failTimeout(readExit());

      await sleep(Math.min(intervalMs, remainingMs));
      continue;
    }
    clearTimeout(hardTimer);
    clearTimeout(exitTimer);
    return { attempts, elapsedMs: now() - start, result };
  }
}

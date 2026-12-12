import path from 'node:path';

// Shared validation + pure cron math for the multi-mission scheduler slice.
// Used by persistent-runs.mjs (run-record storage at open/seed time) and by
// mission-scheduler.mjs (config-read validation + trigger evaluation), so
// both sides enforce exactly the same rules with field-named E_INPUT errors
// (the codebase validator style: strict keys, typed errors, no coercion).

export const AGING_STEP_MS = 60000;
export const AGING_CAP = 10;
// Default admission cap. Existing session-capacity patterns in this repo:
// tasks default maxConcurrentTasks=5 (tasks/store.mjs, manager schedule())
// and agent-rack itself caps simultaneous sessions at 5 (tasks/
// session-capacity.mjs). The scheduler defaults to the same 5; one action
// per tick still bounds per-tick work regardless of the cap.
export const DEFAULT_MAX_CONCURRENT = 5;

/**
 * @typedef {{ name: string, min: number, max: number }} CronRange
 * @typedef {{ expression: string, minute: Set<number>, hour: Set<number>, dayOfMonth: Set<number>, month: Set<number>, dayOfWeek: Set<number>, domRestricted: boolean, dowRestricted: boolean }} ParsedCron
 * @typedef {{ onMessageToDot: boolean, cron?: string, onFileChange?: string[] }} WakeConfig
 * @typedef {{ priority: number, wake: WakeConfig, hasConfig: boolean }} NormalizedSchedulerConfig
 */

/**
 * @param {string} code
 * @param {string} message
 * @returns {Error & { code: string }}
 */
const fail = (code, message) => Object.assign(new Error(message), { code });
/**
 * @param {string} field
 * @param {string} detail
 * @returns {Error & { code: string }}
 */
export const schedulerFieldError = (field, detail) =>
  fail('E_INPUT', `Invalid scheduler field "${field}": ${detail}.`);

/**
 * Effective priority under aging: priority + min(cap, floor(waitMs/stepMs)).
 * A mission that stays ready gains +1 per full step waited, capped, so a
 * low-priority mission eventually ties a high-priority one and then wins
 * the oldest-lastAdvancedAt tie-break (see mission-scheduler.mjs).
 */
/**
 * @param {number} priority
 * @param {number} waitMs
 * @param {{ stepMs?: number, cap?: number }} [options]
 * @returns {number}
 */
export function computeEffectivePriority(priority, waitMs, { stepMs = AGING_STEP_MS, cap = AGING_CAP } = {}) {
  const waited = Number.isFinite(waitMs) && waitMs > 0 ? Math.floor(waitMs / stepMs) : 0;
  return priority + Math.min(cap, waited);
}

/**
 * @param {unknown} value
 * @param {string} [field]
 * @returns {number}
 */
export function normalizePriority(value, field = 'priority') {
  if (!Number.isSafeInteger(value) || /** @type {number} */ (value) < -1000 || /** @type {number} */ (value) > 1000) {
    throw schedulerFieldError(field, 'priority must be an integer between -1000 and 1000');
  }
  return /** @type {number} */ (value);
}

/**
 * @param {unknown} value
 * @param {string} field
 * @returns {string}
 */
export function assertRelativeSchedulerPath(value, field) {
  if (typeof value !== 'string' || !value.trim() || value.length > 512
      || /[\u0000-\u001f\u007f]/.test(value)
      || path.isAbsolute(value) || /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('\\\\')
      || value.split(/[\\/]+/).includes('..')) {
    throw schedulerFieldError(field, 'paths must be relative to the project root and stay inside it');
  }
  return value;
}

// --- Cron: 5 numeric fields (minute hour day-of-month month day-of-week),
// UTC. Supported syntax per field: '*', '*/n', 'a', 'a-b', 'a-b/n', and
// comma lists of those. Day-of-week 0-6 (0=Sunday); 7 is also accepted and
// normalized to 0, matching common cron. Names (JAN/MON) are rejected.
// Matching follows the classic rule: minute/hour/month must all match;
// for day-of-month/day-of-week, when both are restricted either may match,
// otherwise the restricted one must match.
/** @type {CronRange[]} */
const CRON_RANGES = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'dayOfMonth', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'dayOfWeek', min: 0, max: 7 }, // 7 normalized to 0 below
];
const SEARCH_BOUND_MINUTES = 4 * 366 * 24 * 60;

/**
 * @param {string} spec
 * @param {CronRange} range
 * @param {string} field
 * @returns {Set<number>}
 */
function parseCronField(spec, range, field) {
  /** @type {Set<number>} */
  const values = new Set();
  for (const token of spec.split(',')) {
    const match = /^(\*|\d+-\d+|\d+)(?:\/(\d+))?$/.exec(token);
    if (!match) throw schedulerFieldError(field, `invalid cron ${range.name} field "${spec}"`);
    const step = match[2] === undefined ? 1 : Number(match[2]);
    if (!Number.isSafeInteger(step) || step < 1) {
      throw schedulerFieldError(field, `invalid cron step in "${spec}"`);
    }
    const base = /** @type {string} */ (match[1]);
    /** @type {number} */
    let lo;
    /** @type {number} */
    let hi;
    if (base === '*') { lo = range.min; hi = range.max; }
    else if (base.includes('-')) {
      const [a, b] = base.split('-').map(Number);
      lo = /** @type {number} */ (a); hi = /** @type {number} */ (b);
      if (lo > hi) throw schedulerFieldError(field, `reversed cron range in "${spec}"`);
    } else { lo = hi = Number(base); }
    if (lo < range.min || hi > range.max) {
      throw schedulerFieldError(field, `cron ${range.name} out of range ${range.min}-${range.max} in "${spec}"`);
    }
    for (let value = lo; value <= hi; value += step) {
      values.add(range.name === 'dayOfWeek' && value === 7 ? 0 : value);
    }
  }
  if (!values.size) throw schedulerFieldError(field, `empty cron ${range.name} field`);
  return values;
}

/**
 * @param {unknown} expression
 * @param {string} [field]
 * @returns {ParsedCron}
 */
export function parseCron(expression, field = 'cron') {
  if (typeof expression !== 'string' || !expression.trim()) {
    throw schedulerFieldError(field, 'cron must be a 5-field UTC cron string');
  }
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw schedulerFieldError(field, 'cron must have exactly 5 fields (minute hour day-of-month month day-of-week)');
  }
  const parsed = parts.map((spec, i) => parseCronField(spec, /** @type {CronRange} */ (CRON_RANGES[i]), field));
  return {
    expression: parts.join(' '),
    minute: /** @type {Set<number>} */ (parsed[0]), hour: /** @type {Set<number>} */ (parsed[1]), dayOfMonth: /** @type {Set<number>} */ (parsed[2]), month: /** @type {Set<number>} */ (parsed[3]), dayOfWeek: /** @type {Set<number>} */ (parsed[4]),
    domRestricted: parts[2] !== '*', dowRestricted: parts[4] !== '*',
  };
}

/**
 * @param {ParsedCron} parsed
 * @param {number} atMs
 * @returns {boolean}
 */
export function cronMatchesMinute(parsed, atMs) {
  const date = new Date(atMs);
  if (!parsed.minute.has(date.getUTCMinutes()) || !parsed.hour.has(date.getUTCHours())
      || !parsed.month.has(date.getUTCMonth() + 1)) return false;
  const domMatch = parsed.dayOfMonth.has(date.getUTCDate());
  const dowMatch = parsed.dayOfWeek.has(date.getUTCDay());
  if (parsed.domRestricted && parsed.dowRestricted) return domMatch || dowMatch;
  if (parsed.domRestricted) return domMatch;
  if (parsed.dowRestricted) return dowMatch;
  return true;
}

/**
 * Next minute-aligned fire time strictly after fromMs, or null within the bound. Pure.
 * @param {string | ParsedCron} expression
 * @param {number} fromMs
 * @returns {number | null}
 */
export function nextCronFire(expression, fromMs) {
  const parsed = typeof expression === 'string' ? parseCron(expression) : expression;
  if (!Number.isFinite(fromMs)) throw schedulerFieldError('cron', 'nextCronFire needs a finite fromMs');
  let candidate = (Math.floor(fromMs / 60000) + 1) * 60000;
  for (let i = 0; i < SEARCH_BOUND_MINUTES; i += 1) {
    if (cronMatchesMinute(parsed, candidate)) return candidate;
    candidate += 60000;
  }
  return null;
}

/**
 * @param {number} atMs
 * @returns {number}
 */
export const minuteStartMs = (atMs) => Math.floor(atMs / 60000) * 60000;

/**
 * Normalize a wake config. Unknown keys are rejected naming the field.
 * Defaults: onMessageToDot true (today's behavior: every store mutation,
 * including messages to Dot, wakes the watcher). onFileChange paths are
 * relative to the project root; duplicates are dropped preserving order.
 */
/**
 * @param {unknown} wake
 * @param {string} [field]
 * @returns {WakeConfig}
 */
export function normalizeWakeConfig(wake, field = 'wake') {
  if (wake === undefined) return { onMessageToDot: true };
  if (!wake || typeof wake !== 'object' || Array.isArray(wake)) {
    throw schedulerFieldError(field, 'wake must be an object');
  }
  const obj = /** @type {Record<string, unknown>} */ (wake);
  for (const key of Object.keys(obj)) {
    if (!['cron', 'onMessageToDot', 'onFileChange'].includes(key)) {
      throw schedulerFieldError(`${field}.${key}`, 'unknown wake key');
    }
  }
  /** @type {WakeConfig} */
  const normalized = { onMessageToDot: true };
  if (obj.onMessageToDot !== undefined) {
    if (typeof obj.onMessageToDot !== 'boolean') {
      throw schedulerFieldError(`${field}.onMessageToDot`, 'onMessageToDot must be a boolean');
    }
    normalized.onMessageToDot = obj.onMessageToDot;
  }
  if (obj.cron !== undefined) {
    normalized.cron = parseCron(obj.cron, `${field}.cron`).expression;
  }
  if (obj.onFileChange !== undefined) {
    if (!Array.isArray(obj.onFileChange) || obj.onFileChange.length > 32) {
      throw schedulerFieldError(`${field}.onFileChange`, 'onFileChange must be an array of at most 32 relative paths');
    }
    /** @type {string[]} */
    const paths = [];
    const rawPaths = /** @type {unknown[]} */ (obj.onFileChange);
    rawPaths.forEach((entry, index) => {
      const clean = assertRelativeSchedulerPath(entry, `${field}.onFileChange[${index}]`);
      if (!paths.includes(clean)) paths.push(clean);
    });
    if (paths.length) normalized.onFileChange = paths;
  }
  return normalized;
}

/**
 * Normalize {priority?, wake?} into the stored shape. hasConfig records
 * whether either field was explicitly supplied (legacy runs have none and
 * read back as priority 0 / default wake).
 */
/**
 * @param {unknown} [input]
 * @param {{ priorityField?: string, wakeField?: string }} [options]
 * @returns {NormalizedSchedulerConfig}
 */
export function normalizeSchedulerConfig(input = {},
    { priorityField = 'priority', wakeField = 'wake' } = {}) {
  const { priority, wake } = /** @type {{ priority?: unknown, wake?: unknown }} */ (input);
  return {
    priority: priority === undefined ? 0 : normalizePriority(priority, priorityField),
    wake: normalizeWakeConfig(wake, wakeField),
    hasConfig: priority !== undefined || wake !== undefined,
  };
}

import { silkaError } from '../codemode/errors.mjs';
import { inferVerifyCommands } from './infer-verify.mjs';
import { DEFAULT_ROLE, DEFAULT_SIZE, ROLES, SIZES } from '../routing.mjs';

/**
 * @typedef {{ cmd?: string, grep?: { pattern: string, path: string, absent?: boolean }, file?: { path: string, exists?: boolean } }} AcceptCriterion
 */
/**
 * Unvalidated task input as received from JSON/plans: every field is
 * checked and coerced by `normalizeTaskInput`.
 * @typedef {{ [key: string]: unknown, id?: unknown, title?: unknown, scope?: unknown, deliver?: unknown, verify?: unknown, allowNoVerify?: unknown, allowEmptyDiff?: unknown, accept?: unknown, maxRepairs?: unknown, agent?: unknown, model?: unknown, role?: unknown, size?: unknown, dependsOn?: unknown, planId?: unknown, wave?: unknown, integrationRepairFor?: unknown, ports?: unknown, prompt?: unknown, setup?: unknown, setupMode?: unknown }} TaskInput
 */
/**
 * @typedef {{ id?: string, title: string, scope: string[], deliver: string, verify: string[], verifySource: string, allowNoVerify: boolean, allowEmptyDiff: boolean, accept: AcceptCriterion[], maxRepairs: number, agent?: string, model?: string, role: string, size: string, dependsOn: string[], planId?: string, wave?: number, integrationRepairFor?: string, ports: number, prompt?: string, setup: unknown, setupMode?: string }} NormalizedTask
 */
/**
 * @typedef {{ id?: string, repoRoot?: string, strictVerify?: boolean }} NormalizeTaskOptions
 */

const REQUIRED = ['title', 'scope', 'deliver'];

/**
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeRole(raw) {
  if (raw == null || raw === '') return DEFAULT_ROLE;
  if (!ROLES.includes(String(raw))) {
    throw silkaError('E_TASK_INVALID', `unknown role "${raw}" (use ${ROLES.join(', ')}).`);
  }
  return String(raw);
}

/**
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeSize(raw) {
  if (raw == null || raw === '') return DEFAULT_SIZE;
  if (!SIZES.includes(String(raw))) {
    throw silkaError('E_TASK_INVALID', `unknown size "${raw}" (use ${SIZES.join(', ')}).`);
  }
  return String(raw);
}

/**
 * @param {unknown} raw
 * @returns {string[]}
 */
function parseVerify(raw) {
  if (raw == null || raw === '') return [];
  if (Array.isArray(raw)) return raw.map(String).filter(Boolean);
  return String(raw).split(/\n|&&/).map((s) => s.trim()).filter(Boolean);
}

/**
 * @param {unknown} raw
 * @returns {AcceptCriterion[]}
 */
function parseAccept(raw) {
  if (!raw) return [];
  if (!Array.isArray(raw)) {
    throw silkaError('E_TASK_INVALID', 'accept must be an array.');
  }
  for (const item of /** @type {unknown[]} */ (raw)) {
    if (!item || typeof item !== 'object') {
      throw silkaError('E_TASK_INVALID', 'Each accept criterion must be an object.');
    }
    const criterion = /** @type {{ grep?: { pattern?: unknown, path?: unknown }, file?: { path?: unknown } }} */ (item);
    const keys = Object.keys(item);
    const key = keys[0];
    if (keys.length !== 1 || key === undefined || !['cmd', 'grep', 'file'].includes(key)) {
      throw silkaError('E_TASK_INVALID', 'accept: usa { cmd }, { grep } o { file }.');
    }
    if (criterion.grep && (!criterion.grep.pattern || !criterion.grep.path)) {
      throw silkaError('E_TASK_INVALID', 'accept.grep requires pattern and path.');
    }
    if (criterion.file && !criterion.file.path) {
      throw silkaError('E_TASK_INVALID', 'accept.file requiere path.');
    }
  }
  return /** @type {AcceptCriterion[]} */ (raw);
}

/**
 * @param {TaskInput} raw
 * @param {NormalizeTaskOptions} [options]
 * @returns {NormalizedTask}
 */
export function normalizeTaskInput(raw, { id, repoRoot, strictVerify = false } = {}) {
  if (!raw || typeof raw !== 'object') {
    throw silkaError('E_TASK_INVALID', 'Each task must be an object.');
  }
  const missing = REQUIRED.filter((key) => {
    const v = raw[key];
    return v == null || (typeof v === 'string' && !v.trim());
  });
  if (missing.length) {
    throw silkaError('E_TASK_INVALID', `Faltan campos obligatorios: ${missing.join(', ')}.`);
  }
  const allowNoVerify = Boolean(raw.allowNoVerify);
  let verify = parseVerify(raw.verify);
  let verifySource = verify.length ? 'declarado' : 'pendiente';
  if (!verify.length && !allowNoVerify && repoRoot) {
    const inferred = inferVerifyCommands(repoRoot);
    if (inferred?.length) {
      verify = inferred;
      verifySource = 'inferido';
    } else if (strictVerify) {
      throw silkaError('E_TASK_INVALID', 'Set verify explicitly or configure a check that can be inferred from the repository.');
    }
  }
  if (!verify.length && allowNoVerify) verifySource = 'ninguno';

  const scope = Array.isArray(raw.scope)
    ? raw.scope.map(String).filter(Boolean)
    : String(raw.scope).split(/[,;\n]/).map((s) => s.trim()).filter(Boolean);
  const dependsOn = Array.isArray(raw.dependsOn)
    ? raw.dependsOn.map(String).filter(Boolean)
    : (raw.dependsOn ? [String(raw.dependsOn)] : []);
  const wave = Number(raw.wave);
  const ports = Number(raw.ports);
  const maxRepairs = Number(raw.maxRepairs);
  return {
    id: /** @type {string | undefined} */ (id || raw.id),
    title: String(raw.title).trim(),
    scope,
    deliver: String(raw.deliver).trim(),
    verify,
    verifySource,
    allowNoVerify,
    // BUG-09: a change-free task fails the card unless it is declared that it may not have them.
    allowEmptyDiff: Boolean(raw.allowEmptyDiff),
    accept: parseAccept(raw.accept),
    maxRepairs: Number.isInteger(maxRepairs) && maxRepairs >= 0 ? maxRepairs : 2,
    agent: raw.agent ? String(raw.agent) : undefined,
    model: raw.model ? String(raw.model) : undefined,
    // model-routing: role and size choose agent and model from .silka/routing.json (if any).
    role: normalizeRole(raw.role),
    size: normalizeSize(raw.size),
    dependsOn,
    planId: raw.planId ? String(raw.planId) : undefined,
    wave: Number.isInteger(wave) && wave >= 0 ? wave : undefined,
    integrationRepairFor: raw.integrationRepairFor ? String(raw.integrationRepairFor) : undefined,
    ports: Number.isInteger(ports) && ports > 0 ? ports : 0,
    prompt: raw.prompt ? String(raw.prompt) : undefined,
    setup: raw.setup,
    setupMode: raw.setupMode === 'link' ? 'link' : (raw.setupMode === 'install' ? 'install' : undefined),
  };
}

/**
 * @param {TaskInput[]} items
 * @param {NormalizeTaskOptions} [opts]
 * @returns {NormalizedTask[]}
 */
export function validateTaskList(items, opts = {}) {
  if (!Array.isArray(items) || !items.length) {
    throw silkaError('E_TASK_INVALID', 'The plan must be a non-empty list of tasks.');
  }
  return items.map((item) => normalizeTaskInput(item, opts));
}
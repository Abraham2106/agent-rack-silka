import fs from 'node:fs';
import path from 'node:path';
import { silkaError } from '../codemode/errors.mjs';
import { inferVerifyCommands } from '../tasks/infer-verify.mjs';
import { normalizeTaskInput } from '../tasks/model.mjs';
import { newTaskId } from '../tasks/store.mjs';
import { newPlanId } from './store.mjs';
import { computeWaves } from './waves.mjs';

/**
 * @typedef {{ tasks: import('../tasks/model.mjs').NormalizedTask[], plan: import('./store.mjs').PlanRecord | null }} ParsedPlanDocument
 * @typedef {{ tasks?: unknown, waves?: unknown, integration?: unknown, planId?: unknown, id?: unknown }} PlanDocumentRaw
 * @typedef {{ verify?: unknown, accept?: unknown, setup?: unknown, maxRepairs?: unknown }} IntegrationRaw
 */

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
 * @param {unknown} integration
 * @param {string | undefined} repoRoot
 * @returns {import('./store.mjs').IntegrationConfig | null}
 */
function parseIntegration(integration, repoRoot) {
  if (!integration || typeof integration !== 'object') return null;
  const raw = /** @type {IntegrationRaw} */ (integration);
  let verify = parseVerify(raw.verify);
  let verifySource = verify.length ? 'declarado' : 'pendiente';
  if (!verify.length && repoRoot) {
    const inferred = inferVerifyCommands(repoRoot);
    if (inferred?.length) {
      verify = inferred;
      verifySource = 'inferido';
    }
  }
  const maxRepairs = Number(raw.maxRepairs);
  const setup = raw.setup != null ? raw.setup : { mode: 'link' };
  return {
    verify,
    verifySource,
    accept: /** @type {import('../tasks/model.mjs').AcceptCriterion[]} */ (raw.accept || []),
    setup,
    maxRepairs: Number.isInteger(maxRepairs) && maxRepairs >= 0 ? maxRepairs : 2,
  };
}

/**
 * @param {unknown} raw
 * @param {{ repoRoot?: string, planId?: string }} [options]
 * @returns {ParsedPlanDocument}
 */
export function parsePlanDocument(raw, { repoRoot, planId } = {}) {
  if (Array.isArray(raw)) {
    /** @type {import('../tasks/model.mjs').TaskInput[]} */
    const items = /** @type {import('../tasks/model.mjs').TaskInput[]} */ (raw);
    const tasks = items.map((item) => normalizeTaskInput(item, { repoRoot, strictVerify: true }));
    return { tasks, plan: null };
  }
  if (!raw || typeof raw !== 'object') {
    throw silkaError('E_TASK_INVALID', 'The plan must be a list or an object with tasks.');
  }
  const doc = /** @type {PlanDocumentRaw} */ (raw);
  const list = Array.isArray(doc.tasks) ? doc.tasks : null;
  if (!list?.length) {
    throw silkaError('E_TASK_INVALID', 'The plan should include non-empty tasks.');
  }
  /** @type {import('../tasks/model.mjs').TaskInput[]} */
  const taskInputs = /** @type {import('../tasks/model.mjs').TaskInput[]} */ (list);
  const tasks = taskInputs.map((item) => normalizeTaskInput(item, {
    repoRoot,
    strictVerify: true,
    id: /** @type {string} */ (item.id || newTaskId()),
  }));
  const waves = computeWaves(tasks, /** @type {string[][] | undefined} */ (doc.waves));
  const integration = doc.integration ? parseIntegration(doc.integration, repoRoot) : null;
  const id = /** @type {string} */ (planId || doc.planId || doc.id || newPlanId());
  for (const task of tasks) {
    for (let w = 0; w < waves.length; w += 1) {
      const waveIds = waves[w];
      if (waveIds && task.id !== undefined && waveIds.includes(task.id)) {
        task.planId = id;
        task.wave = w;
      }
    }
  }
  return {
    tasks,
    plan: integration ? {
      id,
      integration,
      waves,
      wavesState: waves.map((_, index) => ({
        index,
        status: 'pending',
        mergeCommits: [],
        evidence: null,
        culpritTaskId: null,
        waveCard: null,
        blockedReason: null,
      })),
    } : null,
  };
}

/**
 * @param {string} filePath
 * @param {string} [cwd]
 * @returns {ParsedPlanDocument}
 */
export function planDocumentFromFile(filePath, cwd = process.cwd()) {
  const abs = path.resolve(cwd, filePath);
  if (!fs.existsSync(abs)) {
    throw silkaError('E_NOT_FOUND', `No existe el plan: ${abs}`);
  }
  const text = fs.readFileSync(abs, 'utf8');
  /** @type {unknown} */
  let parsed;
  if (abs.toLowerCase().endsWith('.json')) {
    parsed = JSON.parse(text);
  } else {
    try {
      parsed = JSON.parse(text);
    } catch {
      const block = text.match(/```json\s*([\s\S]*?)```/i);
      if (!block) throw silkaError('E_TASK_INVALID', 'Formato de plan no reconocido.');
      parsed = JSON.parse(/** @type {string} */ (block[1]));
    }
  }
  return parsePlanDocument(parsed, { repoRoot: path.resolve(cwd) });
}

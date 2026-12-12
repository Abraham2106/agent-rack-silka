// model routing (FR-MR-01..04): `.silka/routing.json` versioned table that assigns agent and model
// by role (plan, implement, review) and size (small, medium, large).
//
// Format:
//   { "version": 1,
//     "rules": {
//       "implementar": { "chica": { "agent": "codex", "models": ["gpt-a", "gpt-b"] } } } }
//
// Without a file, the table is empty: every task uses its explicit or default (current behavior).
import fs from 'node:fs';
import path from 'node:path';
import { silkaError } from './codemode/errors.mjs';
import { unavailableModels } from './models.mjs';

/**
 * @typedef {{ agent?: string, models: string[] }} RoutingRule
 * @typedef {{ version: number, rules: Record<string, Record<string, RoutingRule>> }} RoutingTable
 * @typedef {{ role?: string, size?: string, agent?: string, model?: string, [key: string]: unknown }} RoutingTask
 * @typedef {{ routing?: RoutingTable | null, defaultAgent?: string, defaultModel?: string, attempt?: number }} ResolveRoutingOpts
 * @typedef {{ from: string, to: string, reason: string }} RoutingFallback
 * @typedef {{ role: string, size: string, agent: string | undefined, model: string | undefined, rule: string, agentRule: string, fallback: RoutingFallback | null, attempt?: number }} RoutingResult
 */

export const ROLES = ['planificar', 'implementar', 'revisar'];
export const SIZES = ['chica', 'media', 'grande'];
export const DEFAULT_ROLE = 'implementar';
export const DEFAULT_SIZE = 'media';

/**
 * @param {string} repoRoot
 * @returns {string}
 */
export const routingFile = (repoRoot) => path.join(repoRoot, '.silka', 'routing.json');

/**
 * Valid and normalize the content of routing.json. Throw E_TASK_INVALID if something does not fit.
 * @param {unknown} raw
 * @returns {RoutingTable}
 */
export function parseRouting(raw) {
  if (raw == null) return { version: 1, rules: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw silkaError('E_TASK_INVALID', 'routing.json must be an object with a "rules" key.');
  }
  const rawRecord = /** @type {{ rules?: unknown }} */ (raw);
  const rules = /** @type {Record<string, unknown>} */ (rawRecord.rules ?? {});
  if (typeof rules !== 'object' || Array.isArray(rules)) {
    throw silkaError('E_TASK_INVALID', 'routing.json: "rules" must map roles to rule objects.');
  }
  /** @type {Record<string, Record<string, RoutingRule>>} */
  const out = {};
  for (const role of Object.keys(rules)) {
    if (!ROLES.includes(role)) {
      throw silkaError('E_TASK_INVALID', `routing.json: unknown role "${role}" (use ${ROLES.join(', ')}).`);
    }
    const bySize = /** @type {Record<string, unknown>} */ (rules[role] ?? {});
    if (typeof bySize !== 'object' || Array.isArray(bySize)) {
      throw silkaError('E_TASK_INVALID', `routing.json: role "${role}" must map sizes to rules.`);
    }
    out[role] = {};
    for (const size of Object.keys(bySize)) {
      if (!SIZES.includes(size)) {
        throw silkaError('E_TASK_INVALID', `routing.json: unknown size "${size}" for role "${role}" (use ${SIZES.join(', ')}).`);
      }
      const rule = /** @type {{ models?: unknown, agent?: unknown }} */ (bySize[size] ?? {});
      const models = rule.models == null ? [] : rule.models;
      if (!Array.isArray(models) || models.some(
        /** @param {unknown} m @returns {boolean} */
        (m) => typeof m !== 'string' || !m.trim())) {
        throw silkaError('E_TASK_INVALID', `routing.json: ${role}/${size}.models must be an array of strings.`);
      }
      if (rule.agent != null && (typeof rule.agent !== 'string' || !rule.agent.trim())) {
        throw silkaError('E_TASK_INVALID', `routing.json: ${role}/${size}.agent must be a string.`);
      }
      const sizeOut = /** @type {Record<string, RoutingRule>} */ (out[role]);
      sizeOut[size] = {
        agent: rule.agent ? String(rule.agent).trim() : undefined,
        models: models.map((m) => m.trim()),
      };
    }
  }
  return { version: 1, rules: out };
}

/**
 * Load the repo table. Without file returns the empty table (current behavior).
 * @param {string} repoRoot
 * @returns {RoutingTable}
 */
export function loadRouting(repoRoot) {
  const file = routingFile(repoRoot);
  if (!fs.existsSync(file)) return parseRouting(null);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    const record = /** @type {{ message?: unknown } | null | undefined} */ (err);
    throw silkaError('E_TASK_INVALID', `Invalid JSON in routing.json: ${record?.message}`);
  }
  return parseRouting(raw);
}

/**
 * Resolves agent and model of a task. Order of precedence: explicit task, table rule
 * for its role and size, and finally the default. A model of the table marked not available
 * (models.mjs) falls to the next of your list and is recorded in `fallback`.
 * @param {RoutingTask} task
 * @param {ResolveRoutingOpts} [opts]
 * @returns {RoutingResult}
 */
export function resolveRouting(task, { routing, defaultAgent = 'codex', defaultModel = '', attempt = 0 } = {}) {
  // Escalation hint (cheap-first routing): attempt 0 is the historical pick
  // (first available model in the rule, byte-identical to before this slice);
  // attempt>=1 walks the rule's available models and clamps at the last one.
  // An explicit task model still wins over escalation.
  if (!Number.isSafeInteger(attempt) || attempt < 0) {
    throw silkaError('E_TASK_INVALID', 'routing attempt must be a non-negative integer.');
  }
  const role = task.role || DEFAULT_ROLE;
  const size = task.size || DEFAULT_SIZE;
  const rule = routing?.rules?.[role]?.[size] || null;
  const unavailable = unavailableModels();
  /** @type {RoutingResult} */
  const out = {
    role,
    size,
    agent: undefined,
    model: undefined,
    rule: 'defecto',
    agentRule: 'defecto',
    fallback: null,
  };

  if (task.agent) {
    out.agent = task.agent;
    out.agentRule = 'explícito';
  } else if (rule?.agent) {
    out.agent = rule.agent;
    out.agentRule = 'tabla';
  } else {
    out.agent = defaultAgent;
  }

  const agentForModel = out.agent;
  if (task.model) {
    out.model = task.model;
    out.rule = 'explícito';
    return out;
  }
  if (rule && rule.models.length) {
    const bad = unavailable[/** @type {string} */ (agentForModel)] || {};
    const first = rule.models[0];
    const available = rule.models.filter((m) => !bad[m]);
    const pick = available[Math.min(attempt, available.length - 1)];
    if (pick) {
      out.model = pick;
      out.rule = 'tabla';
      if (attempt > 0) out.attempt = attempt;
      if (pick !== first) {
        out.fallback = pick === available[0]
          ? { from: /** @type {string} */ (first), to: pick, reason: 'not available with your account' }
          : { from: /** @type {string} */ (first), to: pick, reason: `escalated after verification failure (attempt ${attempt})` };
      }
      return out;
    }
    // No model in the rule works: the default is used and the card notes it.
    out.model = defaultModel || undefined;
    out.rule = 'defecto';
    out.fallback = { from: /** @type {string} */ (first), to: defaultModel || '(no default model)', reason: 'no model of the rule is available' };
    return out;
  }
  if (rule) {
    // The rule sets only the agent: the model follows the default.
    out.rule = 'tabla';
  }
  out.model = defaultModel || undefined;
  return out;
}

/**
 * Text for `silka routing show`: the effective table, with defaults if there is no file.
 * @param {string} repoRoot
 * @param {{ defaultAgent?: string, defaultModel?: string }} [opts]
 * @returns {string}
 */
export function formatRoutingTable(repoRoot, { defaultAgent = 'codex', defaultModel = '' } = {}) {
  const routing = loadRouting(repoRoot);
  const file = routingFile(repoRoot);
  /** @type {string[]} */
  const lines = [
    `Routing table (${fs.existsSync(file) ? file : 'no .silka/routing.json; using defaults'})`,
    `Default: agent=${defaultAgent} model=${defaultModel || '(agent default)'}`,
  ];
  for (const role of ROLES) {
    for (const size of SIZES) {
      const rule = routing.rules[role]?.[size];
      if (!rule) {
        lines.push(`  ${role}/${size}: default`);
        continue;
      }
      const models = rule.models.length ? rule.models.join(' > ') : '(default model)';
      lines.push(`  ${role}/${size}: agent=${rule.agent || defaultAgent} models=${models}`);
    }
  }
  return lines.join('\n');
}

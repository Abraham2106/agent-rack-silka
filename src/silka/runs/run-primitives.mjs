// @ts-check
// Shared pure primitives for the run store (extracted from the run store module,
// TRIAGE-A3-SPLIT-WAVE1): error constructors, id patterns, hashing and the small
// validators the sync-validation and writer-lineage leaves depend on. No state,
// no imports back into the run store module.
import { createHash } from 'node:crypto';

export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export const token = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
export const session = /^[a-zA-Z0-9_-]{8,128}$/;
export const sha256Hex = /^[0-9a-f]{64}$/;
/**
 * @param {string} code
 * @param {string} message
 * @returns {Error & { code: string }}
 */
export const fail = (code, message) => Object.assign(new Error(message), { code });
/** @returns {Error & { code: string }} */
export const input = () => fail('E_INPUT', 'Invalid run arguments.');
/**
 * @param {unknown} n
 * @returns {boolean}
 */
export const integer = (n) => Number.isSafeInteger(n);
/**
 * @param {unknown} value
 * @returns {string}
 */
export const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const variantKeyPattern = /^[A-Za-z0-9_.:-]{1,128}$/;

// Cross-node sync (DISTRIBUTED-RACK Â§7.13 smallest slice): a node id is a
// bounded colon-free token so holder ids can embed it as
// 'node:<nodeId>:<participant>' without ambiguity. The holder pattern is the
// stored form; plain participant tokens stay valid for legacy rows.
export const syncNodeIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const syncNodeHolderPattern = /^node:[A-Za-z0-9][A-Za-z0-9_-]{0,63}:[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

// Variant spawning (Â§7.6 smallest slice): N sibling follow-up rows for one
// checkpoint, keyed deterministically as baseKey + ':v' + index so a
// restarted supervisor re-derives identical followup ids and the delegation
// ledger returns the same sessions (no duplicate launches). The default
// baseKey mirrors the mission supervisor's checkpoint key.
/**
 * @param {string} runId
 * @param {number} checkpointIndex
 * @returns {string}
 */
export const variantBaseKey = (runId, checkpointIndex) => `mission:${runId}:cp:${checkpointIndex}`;
/**
 * @param {string} baseKey
 * @param {number} index
 * @returns {string}
 */
export const variantIdempotencyKey = (baseKey, index) => `${baseKey}:v${index}`;

export const RUN_ROLES = Object.freeze(['viewer', 'editor', 'coordinator', 'owner']);

/** @typedef {{ maxTurns?: number, maxWallMs?: number }} VariantBudget */
/**
 * @param {VariantBudget | null | undefined} budget
 * @returns {VariantBudget}
 */
export function variantBudgetOf(budget) {
  if (budget === undefined) return {};
  if (!budget || typeof budget !== 'object' || Array.isArray(budget)
      || Object.keys(budget).some((key) => !['maxTurns', 'maxWallMs'].includes(key))) throw input();
  /** @type {VariantBudget} */
  const normalized = {};
  for (const key of /** @type {Array<keyof VariantBudget>} */ (['maxTurns', 'maxWallMs'])) {
    if (budget[key] !== undefined) {
      if (!integer(budget[key]) || budget[key] < 1) throw input();
      normalized[key] = budget[key];
    }
  }
  return normalized;
}

/**
 * @param {unknown} id
 * @returns {void}
 */
export function assertUuid(id) {
  if (typeof id !== 'string' || !uuid.test(id)) throw input();
}

/**
 * @template T
 * @param {Record<string, T>} table
 * @param {string} key
 * @returns {T | undefined}
 */
export function recordOf(table, key) {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/** @returns {Error & { code: string }} */
export const unavailable = () => fail('E_NOT_FOUND', 'Run not available.');

/**
 * @param {VariantBudget | null | undefined} a
 * @param {VariantBudget | null | undefined} b
 * @returns {boolean}
 */
export const sameVariantBudget = (a, b) => JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});

/**
 * @param {unknown} args
 * @param {string[]} allow
 * @param {string[]} [required]
 * @returns {void}
 */
export function fields(args, allow, required = allow) {
  if (!args || typeof args !== 'object' || Array.isArray(args)
      || Object.keys(args).some((key) => !allow.includes(key))
      || required.some((key) => !Object.hasOwn(args, key))) throw input();
}

/**
 * @param {string | undefined} after
 * @param {string} id
 * @param {number} count
 * @returns {number}
 */
export function position(after, id, count) {
  if (after === undefined) return 0;
  if (typeof after !== 'string' || after.length > 96) throw input();
  const value = Buffer.from(after, 'base64url').toString('utf8');
  const [bound, sequence] = value.split(':');
  const n = Number(sequence);
  if (bound !== id || !integer(n) || n < 0 || n > count
      || Buffer.from(id + ':' + n).toString('base64url') !== after) throw input();
  return n;
}

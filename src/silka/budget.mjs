import { createHash } from 'node:crypto';

// Per-run budgets (COST-BUDGETS smallest honest slice) + exact-hash semantic
// cache helpers. Pure derivation only: spend is ALWAYS derived from the run
// journal receipts (single source, no parallel counter store that can drift).
//
// Dimensions:
//   turns   receipt turns: per session the max binding turn (rack receipts),
//           else the receipt count for that session. Hard budget.
//   wall    injected now() minus the run start (createdAt, else first journal
//           event). Hard budget.
//   tokens  TOKENS-AS-REPORTED only. Upstream delegation status today carries
//           turnCount/exitCode and NO usage field into runs (grep: usage only
//           exists in metrics/tokensFromAgentReport for the task manager), so
//           a token budget over null observations is 'unmeasurable': spent
//           stays null (never 0, never estimated) and it can never hard-stop.
//           When a hub ever reports a complete usage object it is forwarded
//           (delegation.observeRuntime) and stored on the receipt; a partial
//           usage (input without output) is still unknown, never a total.

export const BUDGET_KEYS = Object.freeze(['maxTurns', 'maxWallMs', 'maxTokensReported']);
export const BUDGET_DIMENSIONS = Object.freeze(['turns', 'wall-clock', 'tokens-reported']);

/**
 * @typedef {Record<string, number> & { maxTurns?: number, maxWallMs?: number, maxTokensReported?: number }} BudgetConfig
 * @typedef {{ turns: number, wallMs: number | null, tokensReported: number | null, tokensState: string, receipts: number, reportedReceipts: number }} DerivedSpend
 * @typedef {{ turns?: unknown, wallMs?: unknown, tokensReported?: unknown, tokensState?: unknown, receipts?: unknown, reportedReceipts?: unknown }} SpendLike
 * @typedef {{ limit: number | null, spent: number | null, state: string }} BudgetDimension
 * @typedef {{ budget: BudgetConfig, hasBudget: boolean, spend: DerivedSpend, dimensions: { turns: BudgetDimension, wall: BudgetDimension, tokens: BudgetDimension }, exhausted: boolean, exhaustReason: string | null }} BudgetEvaluation
 * @typedef {{ [key: string]: unknown }} LooseObject
 * @typedef {{ tokensReported?: unknown, totalTokens?: unknown, total_tokens?: unknown, total?: unknown, usage?: unknown, tokens?: unknown, evidence?: { observed?: unknown }, [key: string]: unknown }} TokenSource
 * @typedef {{ sessionId?: string, turn?: unknown, binding?: { sessionId?: string, turn?: unknown, [key: string]: unknown } | null, [key: string]: unknown }} LooseReceipt
 * @typedef {{ view?: { source?: string, eventId?: string, [key: string]: unknown } | null, receipt?: unknown, at?: unknown, [key: string]: unknown }} SpendRecord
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
export const budgetFieldError = (field, detail) =>
  fail('E_INPUT', `Invalid budget field "${field}": ${detail}.`);

/**
 * @param {unknown} budget
 * @param {string} [field]
 * @returns {BudgetConfig}
 */
export function normalizeBudget(budget, field = 'budget') {
  if (budget === undefined) return {};
  if (!budget || typeof budget !== 'object' || Array.isArray(budget)) {
    throw budgetFieldError(field, 'budget must be an object');
  }
  const obj = /** @type {Record<string, unknown>} */ (budget);
  for (const key of Object.keys(obj)) {
    if (!BUDGET_KEYS.includes(key)) throw budgetFieldError(`${field}.${key}`, 'unknown budget key');
  }
  /** @type {BudgetConfig} */
  const normalized = {};
  for (const key of BUDGET_KEYS) {
    const value = obj[key];
    if (value !== undefined) {
      if (!Number.isSafeInteger(value) || /** @type {number} */ (value) < 1) {
        throw budgetFieldError(`${field}.${key}`, 'must be a positive safe integer');
      }
      normalized[key] = /** @type {number} */ (value);
    }
  }
  return normalized;
}

/**
 * @param {unknown} budget
 * @returns {boolean}
 */
export const hasBudget = (budget) => Boolean(budget) && BUDGET_KEYS.some((key) => (/** @type {Record<string, unknown>} */ (budget))[key] != null);

/**
 * @param {unknown} task
 * @returns {string}
 */
export function normalizeTaskText(task) {
  if (typeof task !== 'string') throw budgetFieldError('task', 'task must be a string');
  return task.trim().replace(/\s+/g, ' ');
}

/**
 * @param {unknown} value
 * @returns {string}
 */
const hashOf = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Exact structural cache key over the normalized task text. This is called a
// cache only in the sense of normalized-text equality: no embeddings, no
// fuzzy/semantic similarity.
/**
 * @param {{ projectSessionId?: unknown, task: unknown, access?: unknown, role?: unknown }} options
 * @returns {string}
 */
export function semanticCacheKey({ projectSessionId, task, access, role }) {
  return hashOf([projectSessionId, normalizeTaskText(task), access, role]);
}

/**
 * @param {Record<string, unknown> | null | undefined} obj
 * @param {readonly string[]} keys
 * @returns {number | null}
 */
function pickInt(obj, keys) {
  for (const key of keys) {
    const value = obj?.[key];
    if (Number.isSafeInteger(value) && /** @type {number} */ (value) >= 0) return /** @type {number} */ (value);
  }
  return null;
}

// Reported tokens for one receipt/hub-info object, or null when unreported
// or only partially reported. Only fields that exist upstream are read:
// a whole-report total (tokensReported/totalTokens/total_tokens) or a
// complete input+output pair (the metrics/tokens.mjs field sets).
/**
 * @param {unknown} source
 * @returns {number | null}
 */
export function tokensReportedOf(source) {
  if (!source || typeof source !== 'object') return null;
  const src = /** @type {TokenSource} */ (source);
  const direct = pickInt(src, ['tokensReported']);
  if (direct !== null) return direct;
  const nested = src.evidence?.observed;
  if (nested && nested !== source) {
    const fromNested = tokensReportedOf(nested);
    if (fromNested !== null) return fromNested;
  }
  const usage = src.usage ?? src.tokens;
  if (usage && typeof usage === 'object') {
    const total = pickInt(/** @type {Record<string, unknown>} */ (usage), ['tokensReported', 'totalTokens', 'total_tokens', 'total']);
    if (total !== null) return total;
    const tokensIn = pickInt(/** @type {Record<string, unknown>} */ (usage), ['input_tokens', 'inputTokens', 'prompt_tokens', 'tokensIn']);
    const tokensOut = pickInt(/** @type {Record<string, unknown>} */ (usage), ['output_tokens', 'outputTokens', 'completion_tokens', 'tokensOut']);
    if (tokensIn !== null && tokensOut !== null) return tokensIn + tokensOut;
    return null;
  }
  const total = pickInt(src, ['totalTokens', 'total_tokens']);
  if (total !== null) return total;
  return null;
}

// Spend derived from journal records ([{view, receipt, at}] in journal order).
/**
 * @param {SpendRecord[] | null | undefined} records
 * @param {{ nowMs?: number, startedAtMs?: number }} [options]
 * @returns {DerivedSpend}
 */
export function deriveSpend(records, { nowMs, startedAtMs } = {}) {
  const receipts = (records ?? []).filter((r) => r?.view?.source === 'runtime' && r?.receipt);
  /** @type {Map<string, { maxTurn: number | null, count: number }>} */
  const bySession = new Map();
  let tokensReported = 0;
  let reportedReceipts = 0;
  for (const record of receipts) {
    const receipt = /** @type {LooseReceipt} */ (record.receipt);
    const sessionId = /** @type {string} */ (receipt.binding?.sessionId ?? receipt.sessionId ?? record.view?.eventId);
    const bucket = bySession.get(sessionId) ?? { maxTurn: null, count: 0 };
    bucket.count += 1;
    const turn = receipt.binding?.turn ?? receipt.turn;
    if (Number.isSafeInteger(turn) && /** @type {number} */ (turn) >= 1) {
      bucket.maxTurn = bucket.maxTurn === null ? /** @type {number} */ (turn) : Math.max(bucket.maxTurn, /** @type {number} */ (turn));
    }
    bySession.set(sessionId, bucket);
    if (tokensReportedOf(receipt) !== null) {
      tokensReported += /** @type {number} */ (tokensReportedOf(receipt));
      reportedReceipts += 1;
    }
  }
  let turns = 0;
  for (const bucket of bySession.values()) turns += bucket.maxTurn ?? bucket.count;
  const wallMs = Number.isFinite(nowMs) && Number.isFinite(startedAtMs)
    ? Math.max(0, Math.round(/** @type {number} */ (nowMs) - /** @type {number} */ (startedAtMs))) : null;
  return {
    turns,
    wallMs,
    tokensReported: reportedReceipts > 0 ? tokensReported : null,
    tokensState: receipts.length === 0 || reportedReceipts === 0
      ? 'unmeasurable'
      : reportedReceipts < receipts.length ? 'partial' : 'reported',
    receipts: receipts.length,
    reportedReceipts,
  };
}

// Evaluate a normalized budget against derived spend. Exhaustion is measured
// against the NEXT spend action (>= limit means the next delegate would
// exceed), except tokens, which only exhaust on a complete reported total.
/**
 * @param {BudgetConfig | null | undefined} budget
 * @param {SpendLike} spend
 * @returns {BudgetEvaluation}
 */
export function evaluateBudget(budget, spend) {
  const limits = {
    turns: budget?.maxTurns ?? null,
    'wall-clock': budget?.maxWallMs ?? null,
    'tokens-reported': budget?.maxTokensReported ?? null,
  };
  const turnsSpent = /** @type {number} */ (spend.turns);
  const wallSpent = /** @type {number | null} */ (spend.wallMs);
  const tokensSpent = /** @type {number | null} */ (spend.tokensReported);
  const tokensState = /** @type {string} */ (spend.tokensState);
  /**
   * @param {number | null} limit
   * @param {number | null | undefined} spent
   * @param {string} state
   * @returns {BudgetDimension}
   */
  const dimension = (limit, spent, state) => ({ limit, spent: spent ?? null, state });
  const turnsExhausted = limits.turns !== null && turnsSpent >= limits.turns;
  const wallExhausted = limits['wall-clock'] !== null && wallSpent !== null
    && wallSpent >= limits['wall-clock'];
  const tokensComplete = tokensState === 'reported' && tokensSpent !== null;
  const tokensExhausted = limits['tokens-reported'] !== null && tokensComplete
    && tokensSpent >= limits['tokens-reported'];
  const dimensions = {
    turns: dimension(limits.turns, turnsSpent,
      limits.turns === null ? 'unconfigured' : turnsExhausted ? 'exhausted' : 'within'),
    wall: dimension(limits['wall-clock'], wallSpent,
      limits['wall-clock'] === null ? 'unconfigured'
        : wallSpent === null ? 'unmeasurable' : wallExhausted ? 'exhausted' : 'within'),
    tokens: dimension(limits['tokens-reported'], tokensSpent,
      limits['tokens-reported'] === null ? 'unconfigured'
        : tokensExhausted ? 'exhausted'
          : tokensState === 'reported' ? 'within'
            : tokensState === 'partial' ? 'partial' : 'unmeasurable'),
  };
  const exhaustReason = turnsExhausted ? 'turns'
    : wallExhausted ? 'wall-clock'
      : tokensExhausted ? 'tokens-reported' : null;
  return {
    budget: { ...(budget ?? {}) },
    hasBudget: hasBudget(budget),
    spend: {
      turns: turnsSpent,
      wallMs: wallSpent,
      tokensReported: tokensSpent,
      tokensState,
      receipts: /** @type {number} */ (spend.receipts),
      reportedReceipts: /** @type {number} */ (spend.reportedReceipts),
    },
    dimensions,
    exhausted: exhaustReason !== null,
    exhaustReason,
  };
}

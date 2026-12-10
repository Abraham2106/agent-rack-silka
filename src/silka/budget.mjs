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

const fail = (code, message) => Object.assign(new Error(message), { code });
export const budgetFieldError = (field, detail) =>
  fail('E_INPUT', `Invalid budget field "${field}": ${detail}.`);

export function normalizeBudget(budget, field = 'budget') {
  if (budget === undefined) return {};
  if (!budget || typeof budget !== 'object' || Array.isArray(budget)) {
    throw budgetFieldError(field, 'budget must be an object');
  }
  for (const key of Object.keys(budget)) {
    if (!BUDGET_KEYS.includes(key)) throw budgetFieldError(`${field}.${key}`, 'unknown budget key');
  }
  const normalized = {};
  for (const key of BUDGET_KEYS) {
    if (budget[key] !== undefined) {
      if (!Number.isSafeInteger(budget[key]) || budget[key] < 1) {
        throw budgetFieldError(`${field}.${key}`, 'must be a positive safe integer');
      }
      normalized[key] = budget[key];
    }
  }
  return normalized;
}

export const hasBudget = (budget) => Boolean(budget) && BUDGET_KEYS.some((key) => budget[key] != null);

export function normalizeTaskText(task) {
  if (typeof task !== 'string') throw budgetFieldError('task', 'task must be a string');
  return task.trim().replace(/\s+/g, ' ');
}

const hashOf = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Exact structural cache key over the normalized task text. This is called a
// cache only in the sense of normalized-text equality: no embeddings, no
// fuzzy/semantic similarity.
export function semanticCacheKey({ projectSessionId, task, access, role }) {
  return hashOf([projectSessionId, normalizeTaskText(task), access, role]);
}

function pickInt(obj, keys) {
  for (const key of keys) {
    const value = obj?.[key];
    if (Number.isSafeInteger(value) && value >= 0) return value;
  }
  return null;
}

// Reported tokens for one receipt/hub-info object, or null when unreported
// or only partially reported. Only fields that exist upstream are read:
// a whole-report total (tokensReported/totalTokens/total_tokens) or a
// complete input+output pair (the metrics/tokens.mjs field sets).
export function tokensReportedOf(source) {
  if (!source || typeof source !== 'object') return null;
  const direct = pickInt(source, ['tokensReported']);
  if (direct !== null) return direct;
  const nested = source.evidence?.observed;
  if (nested && nested !== source) {
    const fromNested = tokensReportedOf(nested);
    if (fromNested !== null) return fromNested;
  }
  const usage = source.usage ?? source.tokens;
  if (usage && typeof usage === 'object') {
    const total = pickInt(usage, ['tokensReported', 'totalTokens', 'total_tokens', 'total']);
    if (total !== null) return total;
    const tokensIn = pickInt(usage, ['input_tokens', 'inputTokens', 'prompt_tokens', 'tokensIn']);
    const tokensOut = pickInt(usage, ['output_tokens', 'outputTokens', 'completion_tokens', 'tokensOut']);
    if (tokensIn !== null && tokensOut !== null) return tokensIn + tokensOut;
    return null;
  }
  const total = pickInt(source, ['totalTokens', 'total_tokens']);
  if (total !== null) return total;
  return null;
}

// Spend derived from journal records ([{view, receipt, at}] in journal order).
export function deriveSpend(records, { nowMs, startedAtMs } = {}) {
  const receipts = (records ?? []).filter((r) => r?.view?.source === 'runtime' && r?.receipt);
  const bySession = new Map();
  let tokensReported = 0;
  let reportedReceipts = 0;
  for (const record of receipts) {
    const receipt = record.receipt;
    const sessionId = receipt.binding?.sessionId ?? receipt.sessionId ?? record.view.eventId;
    const bucket = bySession.get(sessionId) ?? { maxTurn: null, count: 0 };
    bucket.count += 1;
    const turn = receipt.binding?.turn ?? receipt.turn;
    if (Number.isSafeInteger(turn) && turn >= 1) {
      bucket.maxTurn = bucket.maxTurn === null ? turn : Math.max(bucket.maxTurn, turn);
    }
    bySession.set(sessionId, bucket);
    if (tokensReportedOf(receipt) !== null) {
      tokensReported += tokensReportedOf(receipt);
      reportedReceipts += 1;
    }
  }
  let turns = 0;
  for (const bucket of bySession.values()) turns += bucket.maxTurn ?? bucket.count;
  const wallMs = Number.isFinite(nowMs) && Number.isFinite(startedAtMs)
    ? Math.max(0, Math.round(nowMs - startedAtMs)) : null;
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
export function evaluateBudget(budget, spend) {
  const limits = {
    turns: budget?.maxTurns ?? null,
    'wall-clock': budget?.maxWallMs ?? null,
    'tokens-reported': budget?.maxTokensReported ?? null,
  };
  const dimension = (limit, spent, state) => ({ limit, spent: spent ?? null, state });
  const turnsExhausted = limits.turns !== null && spend.turns >= limits.turns;
  const wallExhausted = limits['wall-clock'] !== null && spend.wallMs !== null
    && spend.wallMs >= limits['wall-clock'];
  const tokensComplete = spend.tokensState === 'reported' && spend.tokensReported !== null;
  const tokensExhausted = limits['tokens-reported'] !== null && tokensComplete
    && spend.tokensReported >= limits['tokens-reported'];
  const dimensions = {
    turns: dimension(limits.turns, spend.turns,
      limits.turns === null ? 'unconfigured' : turnsExhausted ? 'exhausted' : 'within'),
    wall: dimension(limits['wall-clock'], spend.wallMs,
      limits['wall-clock'] === null ? 'unconfigured'
        : spend.wallMs === null ? 'unmeasurable' : wallExhausted ? 'exhausted' : 'within'),
    tokens: dimension(limits['tokens-reported'], spend.tokensReported,
      limits['tokens-reported'] === null ? 'unconfigured'
        : tokensExhausted ? 'exhausted'
          : spend.tokensState === 'reported' ? 'within'
            : spend.tokensState === 'partial' ? 'partial' : 'unmeasurable'),
  };
  const exhaustReason = turnsExhausted ? 'turns'
    : wallExhausted ? 'wall-clock'
      : tokensExhausted ? 'tokens-reported' : null;
  return {
    budget: { ...(budget ?? {}) },
    hasBudget: hasBudget(budget),
    spend: {
      turns: spend.turns,
      wallMs: spend.wallMs,
      tokensReported: spend.tokensReported,
      tokensState: spend.tokensState,
      receipts: spend.receipts,
      reportedReceipts: spend.reportedReceipts,
    },
    dimensions,
    exhausted: exhaustReason !== null,
    exhaustReason,
  };
}

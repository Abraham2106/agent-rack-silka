import { charTokens } from '../codemode/token-metrics.mjs';
import { NO_DATA } from './fields.mjs';

/**
 * @typedef {{ tokensIn: number | null, tokensOut: number | null, tokensCache: number | null, sources: Record<string, string> }} TokenReport
 */

/** @type {Record<string, string>} */
const EVENT_MAP = {
  codex: 'codex:turn.completed',
  opencode: 'opencode:step_finish',
  cursor: 'cursor:result',
};

/**
 * The agent's real tokens if the event reports them; if not, null (never in silence).
 * @param {string} agent
 * @param {unknown} event
 * @returns {TokenReport}
 */
export function tokensFromAgentReport(agent, event) {
  const src = EVENT_MAP[agent] || `${agent}:evento`;
  if (!event || typeof event !== 'object') {
    return {
      tokensIn: null,
      tokensOut: null,
      tokensCache: null,
      sources: { tokensIn: NO_DATA, tokensOut: NO_DATA, tokensCache: NO_DATA },
    };
  }
  const eventRecord = /** @type {Record<string, unknown>} */ (event);
  const usage = /** @type {Record<string, unknown>} */ (eventRecord.usage || eventRecord.tokens || eventRecord);
  const tokensIn = pickNumber(usage, ['input_tokens', 'inputTokens', 'prompt_tokens', 'tokensIn']);
  const tokensOut = pickNumber(usage, ['output_tokens', 'outputTokens', 'completion_tokens', 'tokensOut']);
  const tokensCache = pickNumber(usage, ['cached_tokens', 'cacheRead', 'tokensCache']);
  return {
    tokensIn,
    tokensOut,
    tokensCache,
    sources: {
      tokensIn: tokensIn == null ? NO_DATA : src,
      tokensOut: tokensOut == null ? NO_DATA : src,
      tokensCache: tokensCache == null ? NO_DATA : src,
    },
  };
}

/**
 * @param {Record<string, unknown> | null | undefined} obj
 * @param {string[]} keys
 * @returns {number | null}
 */
function pickNumber(obj, keys) {
  for (const key of keys) {
    const n = Number(obj?.[key]);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/**
 * explicit estimate (chars/4), never mixed with real measurement.
 * @param {unknown} text
 * @param {string} [field]
 * @returns {Record<string, unknown>}
 */
export function estimateTokensFromText(text, field = 'tokensIn') {
  const n = charTokens(text);
  return {
  [field]: n,
    sources: { [field]: 'estimacion:chars/4' },
  };
}

// Tokens of the manager as reported by the provider (TB-02). They are never estimated by characters:
// If the output reports no usage, everything stays null with the source 'sin dato' and the report calculates no savings.
import { NO_DATA } from '../../src/silka/metrics/fields.mjs';

export const USAGE_SOURCE = 'claude-cli:usage';

const EMPTY = Object.freeze({
  tokensIn: null,
  tokensOut: null,
  tokensCache: null,
  costUsd: null,
  sources: { tokensIn: NO_DATA, tokensOut: NO_DATA, tokensCache: NO_DATA, costUsd: NO_DATA },
});

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Find the final message with usage: single object (`--output-format json`) or list (stream-json). */
function resultObject(parsed) {
  if (Array.isArray(parsed)) {
    const result = [...parsed].reverse().find((e) => e && typeof e === 'object' && e.type === 'result');
    return result ?? null;
  }
  return parsed && typeof parsed === 'object' ? parsed : null;
}

/**
 * Read the manager's usage from the `claude -p --output-format json` output.
 * tokensIn adds cache-free entry, cache writing and cache reading: it is all that the
 * manager processed as input. tokensCache is just cache reading.
 */
export function managerUsageFromClaudeJson(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout ?? '').trim());
  } catch {
    return { ...EMPTY, sources: { ...EMPTY.sources } };
  }
  const result = resultObject(parsed);
  const usage = result?.usage;
  if (!usage || typeof usage !== 'object') {
    return { ...EMPTY, sources: { ...EMPTY.sources } };
  }
  const input = num(usage.input_tokens);
  const output = num(usage.output_tokens);
  if (input == null || output == null) {
    return { ...EMPTY, sources: { ...EMPTY.sources } };
  }
  const cacheWrite = num(usage.cache_creation_input_tokens) ?? 0;
  const cacheRead = num(usage.cache_read_input_tokens) ?? 0;
  const cost = num(result.total_cost_usd);
  return {
    tokensIn: input + cacheWrite + cacheRead,
    tokensOut: output,
    tokensCache: cacheRead,
    costUsd: cost,
    sources: {
      tokensIn: USAGE_SOURCE,
      tokensOut: USAGE_SOURCE,
      tokensCache: USAGE_SOURCE,
      costUsd: cost == null ? NO_DATA : USAGE_SOURCE,
    },
  };
}

export const OPENCODE_USAGE_SOURCE = 'opencode:step_finish.tokens';

/**
 * Read the manager's usage from `opencode run --format json` (one JSON event per line).
 * Each `step_finish` event carries the provider's usage in part.tokens ({input, output, reasoning,
 * cache: {read, write}}) and the cost in part.cost. Add the steps of the turn.
 * tokensIn = input + cache written + cache read (same criterion as the Claude path);
 * tokensOut = output + reasoning (in real output, reasoning is separate from output).
 * If no step has usage, or a step lacks a field, the data stays null: no data ('sin dato').
 */
export function opencodeUsageFromJsonl(stdout) {
  const parts = [];
  for (const line of String(stdout ?? '').split(/\r?\n/)) {
    const text = line.trim();
    if (!text.startsWith('{')) continue;
    let event;
    try {
      event = JSON.parse(text);
    } catch {
      continue;
    }
    if (event?.type === 'step_finish' && event.part?.tokens) parts.push(event.part);
  }
  const empty = { ...EMPTY, sources: { ...EMPTY.sources } };
  if (parts.length === 0) return empty;
  const sumOf = (pick) => {
    let total = 0;
    for (const p of parts) {
      const v = num(pick(p));
      if (v == null) return null;
      total += v;
    }
    return total;
  };
  const input = sumOf((p) => p.tokens.input);
  const output = sumOf((p) => p.tokens.output);
  const reasoning = sumOf((p) => p.tokens.reasoning);
  const cacheRead = sumOf((p) => p.tokens.cache?.read);
  const cacheWrite = sumOf((p) => p.tokens.cache?.write);
  const cost = sumOf((p) => p.cost);
  if (input == null || output == null || reasoning == null || cacheRead == null || cacheWrite == null) return empty;
  return {
    tokensIn: input + cacheWrite + cacheRead,
    tokensOut: output + reasoning,
    tokensCache: cacheRead,
    costUsd: cost,
    sources: {
      tokensIn: OPENCODE_USAGE_SOURCE,
      tokensOut: OPENCODE_USAGE_SOURCE,
      tokensCache: OPENCODE_USAGE_SOURCE,
      costUsd: cost == null ? NO_DATA : OPENCODE_USAGE_SOURCE,
    },
  };
}

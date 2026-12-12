import { charTokens } from '../codemode/token-metrics.mjs';
import { measureNfrTok01 } from '../codemode/token-metrics.mjs';

/**
 * @typedef {{ id?: string, legacyTokens?: number | null, contextTokens?: number | null, codeModeTokens?: number | null, verifyBaseline?: number | null, verifyWithContext?: number | null, verifyRun?: number | null }} BaselineCase
 * @typedef {{ pr: string, legacyTokens: number | null, runTokens: number | null, tokenDelta: number | null, verifyBaseline: number | null, verifyRun: number | null, verifyOk: boolean | null }} BaselineRow
 * @typedef {{ mode: string, nfrTok01: ReturnType<typeof measureNfrTok01>, estimatedContextOverheadTokens: number, rows: BaselineRow[], avgTokenReduction: number | null }} BaselineTable
 */

/**
 * Comparable table for N pull requests (FR-ME-04 / T-ME-02).
 * Each case has measured token usage or null when unavailable.
 * @param {BaselineCase[]} cases
 * @param {{ withContext?: boolean }} [opts]
 * @returns {BaselineTable}
 */
export function baselineComparisonTable(cases, { withContext = true } = {}) {
  const tok = measureNfrTok01();
  const rows = (cases || []).map((item, index) => {
    const legacy = item.legacyTokens ?? null;
    const optimized = withContext
      ? (item.contextTokens ?? item.codeModeTokens ?? null)
      : (item.codeModeTokens ?? null);
    const verifyBase = item.verifyBaseline ?? null;
    const verifyRun = withContext ? (item.verifyWithContext ?? item.verifyRun ?? null) : (item.verifyRun ?? null);
    return {
      pr: item.id || `PR-${index + 1}`,
      legacyTokens: legacy,
      runTokens: optimized,
      tokenDelta: legacy != null && optimized != null ? legacy - optimized : null,
      verifyBaseline: verifyBase,
      verifyRun,
      verifyOk: verifyBase == null || verifyRun == null ? null : verifyRun >= verifyBase,
    };
  });
  const savings = rows.filter((r) => r.tokenDelta != null);
  const avgSave = savings.length
    ? savings.reduce((n, r) => n + (r.tokenDelta ?? 0), 0) / savings.length
    : null;
  return {
    mode: withContext ? 'with-context' : 'without-context',
    nfrTok01: tok,
    estimatedContextOverheadTokens: charTokens('context-package'),
    rows,
    avgTokenReduction: avgSave,
  };
}
import { redactSecrets } from './redact.mjs';

// Per-run trace assembly + static HTML viewer over telemetry events
// (MISSION §7.2, second slice). Pure functions over plain event objects
// ({ name, ts, runId?, projectSessionId?, sessionId?, turn?, eventId?,
// followupId?, durationMs?, outcome?, errorCode?, attributes? } — the
// telemetry.mjs JSONL shape). No I/O, no server, no network, no deps.
//
// Grouping (assembleTraces):
//   - events with a non-empty string runId group by runId;
//   - events without runId but with a non-empty string sessionId group in
//     their own bucket keyed `session:<sessionId>` (trace.runId is null);
//   - all remaining events group in the single `unscoped` bucket.
//   Non-object entries and entries without a string name are skipped
//   (same tolerance as summarizeTelemetryEvents).
//
// Ordering (deterministic for a given input order): steps sort by
// (ts instant, original input index). Events with a missing/unparseable
// ts sort after all dated events, by input index. Traces sort by
// (startedAt instant with nulls last, bucketKey by code-unit compare).
//
// Parentage — derived ONLY from fields present, never invented:
//   - Only supervisor.pass steps can be parents. The emitter stamps a
//     pass at pass end (ts = end, durationMs = measured length), so a
//     pass with a finite durationMs >= 0 and a parseable ts spans the
//     derivable interval [ts - durationMs, ts].
//   - A non-pass step is parented to a derivable pass when exactly one
//     such pass interval (bounds inclusive) contains the step interval
//     [ts - durationMs, ts] (or the instant [ts, ts] without durationMs).
//   - parent is 'unknown' (ambiguous) when more than one derivable pass
//     contains the step, or when no derivable pass contains it but a
//     pass without a derivable interval ends at/after the step end (its
//     start is unknowable, so containment cannot be ruled out).
//   - Otherwise parent is null (root). Pass steps are always roots.
//   Steps keep causal (ts) order in steps[]; the HTML view walks the
//   parent tree so a pass frame renders above its children.
//
// Costs: costMsByCategory sums finite durationMs >= 0 per category
// (run/publish/supervisor/watch from the event-name prefix, anything
// else 'other'). errorCount counts steps with a non-empty string
// errorCode. totalMs is the trace span (endedAt - startedAt), not a sum.

export const MAX_VISIBLE_STEPS = 200;

export const TRACE_CATEGORIES = Object.freeze(['run', 'publish', 'supervisor', 'watch', 'other']);

/**
 * @typedef {'run' | 'publish' | 'supervisor' | 'watch' | 'other'} TraceCategory
 * @typedef {{ run: number, publish: number, supervisor: number, watch: number, other: number }} CostByCategory
 * @typedef {{ name: string, ts?: unknown, durationMs?: unknown, outcome?: unknown, errorCode?: unknown, runId?: unknown, sessionId?: unknown, projectSessionId?: unknown, turn?: unknown, eventId?: unknown, followupId?: unknown, attributes?: unknown, [key: string]: unknown }} TraceEvent
 * @typedef {{ index: number, inputIndex: number, name: string, category: TraceCategory, ts: string | null, tsMs: number | null, startMs: number | null, endMs: number | null, durationMs: number | null, outcome: string | null, errorCode: string | null, runId: string | null, sessionId: string | null, projectSessionId: string | null, turn: number | string | null, eventId: string | null, followupId: string | null, attributes: Record<string, unknown> | null, parent: number | string | null, depth: number }} TraceStep
 * @typedef {{ bucketKey: string, runId: string | null, sessionId: string | null, raw: TraceStep[] }} TraceBucket
 * @typedef {{ runId: string | null, bucketKey: string, sessionId: string | null, startedAt: string | null, endedAt: string | null, startedMs: number | null, endedMs: number | null, totalMs: number, stepCount: number, errorCount: number, costMsByCategory: CostByCategory, countsByOutcome: Record<string, number>, countsByErrorCode: Record<string, number>, steps: TraceStep[] }} Trace
 * @typedef {{ runId: string | null, span: { startedAt: string | null, endedAt: string | null, totalMs: number }, steps: number, errors: number, costMsByCategory: CostByCategory, firstError: { index: number | null, name: string | null, ts: string | null, errorCode: string } | null }} TraceSummary
 */

/**
 * @param {number} value
 * @returns {number}
 */
function roundMs(value) {
  return Math.round(value * 100) / 100;
}

/**
 * Category of an event name: prefix before '.', allowlisted, else 'other'.
 * @param {unknown} name
 * @returns {TraceCategory}
 */
export function categoryOf(name) {
  const prefix = typeof name === 'string' ? /** @type {string} */ (name.split('.')[0]) : '';
  return TRACE_CATEGORIES.includes(/** @type {TraceCategory} */ (prefix)) ? /** @type {TraceCategory} */ (prefix) : 'other';
}

/**
 * @param {unknown} ts
 * @returns {number | null}
 */
function parseTsMs(ts) {
  if (typeof ts === 'string' && ts) {
    const ms = Date.parse(ts);
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  return null;
}

/**
 * @param {unknown} value
 * @returns {number | null}
 */
function validDurationMs(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function stringOrNull(value) {
  return typeof value === 'string' && value ? value : null;
}

/**
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * @returns {CostByCategory}
 */
function zeroCostByCategory() {
  return { run: 0, publish: 0, supervisor: 0, watch: 0, other: 0 };
}

/**
 * @param {TraceEvent} event
 * @param {number} inputIndex
 * @returns {TraceStep}
 */
function toStep(event, inputIndex) {
  const tsMs = parseTsMs(event.ts);
  const durationMs = validDurationMs(event.durationMs);
  const startMs = tsMs === null ? null : durationMs === null ? tsMs : tsMs - durationMs;
  return {
    index: -1, // assigned after sorting within the trace
    inputIndex,
    name: event.name,
    category: categoryOf(event.name),
    ts: typeof event.ts === 'string' && event.ts ? event.ts : tsMs === null ? null : new Date(tsMs).toISOString(),
    tsMs,
    startMs,
    endMs: tsMs,
    durationMs,
    outcome: stringOrNull(event.outcome),
    errorCode: stringOrNull(event.errorCode),
    runId: stringOrNull(event.runId),
    sessionId: stringOrNull(event.sessionId),
    projectSessionId: stringOrNull(event.projectSessionId),
    turn: typeof event.turn === 'number' && Number.isFinite(event.turn) ? event.turn
      : stringOrNull(event.turn),
    eventId: stringOrNull(event.eventId),
    followupId: stringOrNull(event.followupId),
    attributes: event.attributes && typeof event.attributes === 'object' && !Array.isArray(event.attributes)
      ? { .../** @type {Record<string, unknown>} */ (event.attributes) } : null,
    parent: null,
    depth: 0,
  };
}

/**
 * @param {number | null} outerStart
 * @param {number | null} outerEnd
 * @param {number | null} innerStart
 * @param {number | null} innerEnd
 * @returns {boolean}
 */
function contains(outerStart, outerEnd, innerStart, innerEnd) {
  return outerStart !== null && outerEnd !== null && innerStart !== null && innerEnd !== null
    && innerStart >= outerStart && innerEnd <= outerEnd;
}

/**
 * @param {TraceStep[]} steps
 * @returns {void}
 */
function assignParentage(steps) {
  const passes = steps.filter((s) => s.name === 'supervisor.pass');
  const derivable = passes.filter((s) => s.durationMs !== null && s.tsMs !== null);
  const underivable = passes.filter((s) => !(s.durationMs !== null && s.tsMs !== null));
  for (const step of steps) {
    if (step.name === 'supervisor.pass') continue; // passes are always roots
    const candidates = derivable.filter((p) => contains(p.startMs, p.endMs, step.startMs, step.endMs));
    if (candidates.length === 1) {
      step.parent = /** @type {TraceStep} */ (candidates[0]).index;
    } else if (candidates.length > 1) {
      step.parent = 'unknown';
    } else if (step.endMs !== null
        && underivable.some((p) => p.tsMs !== null && p.tsMs >= /** @type {number} */ (step.endMs))) {
      step.parent = 'unknown';
    } else {
      step.parent = null;
    }
  }
  for (const step of steps) {
    step.depth = typeof step.parent === 'number' ? 1 : 0;
  }
}

/**
 * Group telemetry events into per-run traces (see header for grouping,
 * ordering and parentage rules). Pure: input events are not mutated.
 */
/**
 * @param {unknown} events
 * @returns {Trace[]}
 */
export function assembleTraces(events) {
  /** @type {Map<string, TraceBucket>} */
  const buckets = new Map();
  const list = /** @type {unknown[]} */ (Array.isArray(events) ? events : []);
  list.forEach((rawEvent, inputIndex) => {
    if (!rawEvent || typeof rawEvent !== 'object') return;
    const event = /** @type {TraceEvent} */ (rawEvent);
    if (typeof event.name !== 'string') return;
    const runId = stringOrNull(event.runId);
    const sessionId = stringOrNull(event.sessionId);
    const bucketKey = runId ? `run:${runId}` : sessionId ? `session:${sessionId}` : 'unscoped';
    let bucket = buckets.get(bucketKey);
    if (!bucket) {
      bucket = { bucketKey, runId, sessionId: runId ? null : sessionId, raw: [] };
      buckets.set(bucketKey, bucket);
    }
    bucket.raw.push(toStep(event, inputIndex));
  });

  /** @type {Trace[]} */
  const traces = [];
  for (const bucket of buckets.values()) {
    const steps = bucket.raw.sort((a, b) => {
      const at = a.tsMs === null ? Number.POSITIVE_INFINITY : a.tsMs;
      const bt = b.tsMs === null ? Number.POSITIVE_INFINITY : b.tsMs;
      return at !== bt ? at - bt : a.inputIndex - b.inputIndex;
    });
    steps.forEach((step, i) => { step.index = i; });
    assignParentage(steps);

    let startedMs = null;
    let endedMs = null;
    const costMsByCategory = zeroCostByCategory();
    /** @type {Record<string, number>} */
    const countsByOutcome = {};
    /** @type {Record<string, number>} */
    const countsByErrorCode = {};
    let errorCount = 0;
    for (const step of steps) {
      if (step.startMs !== null) startedMs = startedMs === null ? step.startMs : Math.min(startedMs, step.startMs);
      if (step.endMs !== null) endedMs = endedMs === null ? step.endMs : Math.max(endedMs, step.endMs);
      if (step.durationMs !== null) {
        costMsByCategory[step.category] = roundMs(costMsByCategory[step.category] + step.durationMs);
      }
      const outcomeKey = step.outcome ?? '(none)';
      countsByOutcome[outcomeKey] = (countsByOutcome[outcomeKey] ?? 0) + 1;
      if (step.errorCode) {
        errorCount += 1;
        countsByErrorCode[step.errorCode] = (countsByErrorCode[step.errorCode] ?? 0) + 1;
      }
    }

    traces.push({
      runId: bucket.runId,
      bucketKey: bucket.bucketKey,
      sessionId: bucket.sessionId,
      startedAt: startedMs === null ? null : new Date(startedMs).toISOString(),
      endedAt: endedMs === null ? null : new Date(endedMs).toISOString(),
      startedMs,
      endedMs,
      totalMs: startedMs === null || endedMs === null ? 0 : roundMs(endedMs - startedMs),
      stepCount: steps.length,
      errorCount,
      costMsByCategory,
      countsByOutcome,
      countsByErrorCode,
      steps,
    });
  }

  traces.sort((a, b) => {
    const at = a.startedMs === null ? Number.POSITIVE_INFINITY : a.startedMs;
    const bt = b.startedMs === null ? Number.POSITIVE_INFINITY : b.startedMs;
    return at !== bt ? at - bt : compareStrings(a.bucketKey, b.bucketKey);
  });
  return traces;
}

/**
 * One-screen digest of a trace from assembleTraces. Tolerant of null.
 * @param {Trace | null | undefined} trace
 * @returns {TraceSummary}
 */
export function summarizeTrace(trace) {
  if (!trace || typeof trace !== 'object') {
    return {
      runId: null,
      span: { startedAt: null, endedAt: null, totalMs: 0 },
      steps: 0,
      errors: 0,
      costMsByCategory: zeroCostByCategory(),
      firstError: null,
    };
  }
  const steps = Array.isArray(trace.steps) ? trace.steps : [];
  const first = steps.find((s) => s && stringOrNull(s.errorCode));
  return {
    runId: trace.runId ?? null,
    span: {
      startedAt: trace.startedAt ?? null,
      endedAt: trace.endedAt ?? null,
      totalMs: typeof trace.totalMs === 'number' && Number.isFinite(trace.totalMs) ? trace.totalMs : 0,
    },
    steps: typeof trace.stepCount === 'number' ? trace.stepCount : steps.length,
    errors: typeof trace.errorCount === 'number' ? trace.errorCount : steps.filter((s) => s?.errorCode).length,
    costMsByCategory: { ...zeroCostByCategory(), ...(trace.costMsByCategory ?? {}) },
    firstError: first
      ? { index: first.index ?? null, name: first.name ?? null, ts: first.ts ?? null, errorCode: /** @type {string} */ (first.errorCode) }
      : null,
  };
}

// HTML escaping: the repo has no escapeHtml helper (only redactSecrets),
// so this is the standard five-character escaper; event-derived text is
// additionally passed through redactSecrets before escaping.
/**
 * @param {unknown} value
 * @returns {string}
 */
export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function escText(value) {
  return escapeHtml(redactSecrets(String(value ?? '')));
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function fmtMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'N/D';
  return `${roundMs(value)} ms`;
}

/**
 * @param {number} value
 * @returns {string}
 */
function fmtPct(value) {
  const clamped = Math.min(100, Math.max(0, Number.isFinite(value) ? value : 0));
  return clamped.toFixed(2);
}

/**
 * @param {TraceStep} step
 * @param {Trace} trace
 * @returns {{ left: string, width: string }}
 */
function barGeometry(step, trace) {
  const span = typeof trace.totalMs === 'number' && trace.totalMs > 0 ? trace.totalMs : 0;
  const origin = typeof trace.startedMs === 'number' ? trace.startedMs : null;
  let left = 0;
  let width = 0.5;
  if (span > 0 && origin !== null && typeof step.startMs === 'number') {
    left = ((step.startMs - origin) / span) * 100;
    width = typeof step.durationMs === 'number' ? (step.durationMs / span) * 100 : 0.5;
  } else if (span === 0 && typeof step.durationMs === 'number' && step.durationMs > 0) {
    width = 100;
  }
  if (width > 0 && width < 0.5) width = 0.5;
  return { left: fmtPct(left), width: fmtPct(width) };
}

/**
 * @param {TraceStep} step
 * @param {Trace} trace
 * @returns {string}
 */
function stepRowHtml(step, trace) {
  const { left, width } = barGeometry(step, trace);
  const classes = ['row', `cat-${step.category}`];
  if (step.errorCode) classes.push('err');
  const meta = [];
  if (step.ts) meta.push(escText(step.ts));
  if (step.outcome) meta.push(`outcome=${escText(step.outcome)}`);
  if (step.errorCode) meta.push(`error=${escText(step.errorCode)}`);
  if (step.sessionId) meta.push(`session=${escText(step.sessionId)}`);
  if (step.turn !== null && step.turn !== undefined) meta.push(`turn=${escText(step.turn)}`);
  const action = step.attributes && typeof step.attributes.action === 'string' ? step.attributes.action : null;
  const state = step.attributes && typeof step.attributes.state === 'string' ? step.attributes.state : null;
  if (action) meta.push(`action=${escText(action)}`);
  if (state) meta.push(`state=${escText(state)}`);
  if (step.parent === 'unknown') classes.push('unknown-parent');
  const unknownMark = step.parent === 'unknown' ? ' <span class="unknown">(parent unknown)</span>' : '';
  const indent = (typeof step.depth === 'number' ? step.depth : 0) * 18;
  return `<div class="${classes.join(' ')}" style="margin-left:${indent}px">`
    + `<span class="barwrap"><span class="bar" style="left:${left}%;width:${width}%"></span></span>`
    + ` <span class="name">${escText(step.name)}</span>`
    + ` <span class="dur">${fmtMs(step.durationMs)}</span>`
    + (meta.length ? ` <span class="meta">${meta.join(' ')}</span>` : '')
    + `${unknownMark}</div>`;
}

/**
 * @param {Trace} trace
 * @returns {string[]}
 */
function traceRowsHtml(trace) {
  const steps = Array.isArray(trace.steps) ? trace.steps : [];
  /** @type {Map<number, TraceStep[]>} */
  const childrenByParent = new Map();
  /** @type {TraceStep[]} */
  const roots = [];
  for (const step of steps) {
    if (typeof step.parent === 'number') {
      const list = childrenByParent.get(step.parent) ?? [];
      list.push(step);
      childrenByParent.set(step.parent, list);
    } else {
      roots.push(step);
    }
  }
  /** @type {string[]} */
  const lines = [];
  // DFS over the parent tree: roots and children render in steps order
  // (startMs, then input index), so a pass frame precedes its children.
  /**
   * @param {TraceStep} step
   * @returns {void}
   */
  const visit = (step) => {
    lines.push(stepRowHtml(step, trace));
    for (const child of childrenByParent.get(step.index) ?? []) visit(child);
  };
  for (const root of roots) visit(root);
  return lines;
}

const TRACE_VIEW_CSS = [
  'body{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:13px;margin:24px;color:#1a1a1a;background:#fbfbf9}',
  'h1{font-size:18px}h2{font-size:14px;margin:18px 0 4px}',
  '.digest{color:#555;margin:0 0 8px}',
  '.trace{border-top:1px solid #ddd;padding-top:8px;margin-top:16px}',
  '.row{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:16px}',
  '.row .name{font-weight:600}.row .dur{color:#444}.row .meta{color:#777}',
  '.row.err .name{color:#b00020}.unknown{color:#8a6d00;font-style:italic}',
  '.barwrap{position:relative;display:inline-block;width:240px;max-width:40%;height:12px;background:#eee;vertical-align:middle}',
  '.bar{position:absolute;top:2px;height:8px;background:#5b8def;border-radius:2px}',
  '.cat-publish .bar{background:#3aa655}.cat-supervisor .bar{background:#7a5fd0}',
  '.cat-watch .bar{background:#d9930d}.cat-other .bar{background:#888}',
  '.row.err .bar{background:#d32f2f}',
  'details{margin-top:4px}summary{cursor:pointer;color:#555}',
].join('\n');

/**
 * Render traces (from assembleTraces) as one self-contained static HTML
 * page: inline CSS only, zero JavaScript, no external assets. Output is
 * deterministic (no wall-clock stamps), so identical input renders
 * byte-identical HTML. Traces with more than MAX_VISIBLE_STEPS steps
 * collapse their rows into a <details> section behind a summary row.
 */
/**
 * @param {unknown} traces
 * @param {{ title?: string }} [options]
 * @returns {string}
 */
export function traceToHtml(traces, { title = 'Silka telemetry traces' } = {}) {
  const list = /** @type {Trace[]} */ (Array.isArray(traces) ? traces : []);
  const totalSteps = list.reduce((acc, t) => acc + (typeof t?.stepCount === 'number' ? t.stepCount : (t?.steps?.length ?? 0)), 0);
  const totalErrors = list.reduce((acc, t) => acc + (typeof t?.errorCount === 'number' ? t.errorCount : 0), 0);
  const lines = [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<title>${escText(title)}</title>`,
    `<style>${TRACE_VIEW_CSS}</style>`,
    '</head>',
    '<body>',
    `<h1>${escText(title)}</h1>`,
    `<p class="digest">${list.length} trace(s), ${totalSteps} step(s), ${totalErrors} error(s). `
      + `Durations are per-event durationMs; bar position is step start within the trace span; `
      + `indentation marks supervisor.pass parentage where derivable (see src/silka/trace.mjs).</p>`,
  ];
  if (!list.length) {
    lines.push('<p>No traces.</p>');
  }
  for (const trace of list) {
    const steps = Array.isArray(trace?.steps) ? trace.steps : [];
    const label = trace?.runId ?? trace?.bucketKey ?? 'unscoped';
    const digest = summarizeTrace(trace);
    const cats = TRACE_CATEGORIES
      .filter((c) => digest.costMsByCategory[/** @type {TraceCategory} */ (c)])
      .map((c) => `${c}=${fmtMs(digest.costMsByCategory[/** @type {TraceCategory} */ (c)])}`)
      .join(', ');
    lines.push('<section class="trace">');
    lines.push(`<h2>${escText(label)}</h2>`);
    lines.push(`<p class="digest">span ${escText(digest.span.startedAt ?? 'unknown')} .. `
      + `${escText(digest.span.endedAt ?? 'unknown')} (${fmtMs(digest.span.totalMs)}); `
      + `${digest.steps} step(s), ${digest.errors} error(s)${cats ? `; cost ${cats}` : ''}</p>`);
    const rows = traceRowsHtml(trace);
    if (steps.length > MAX_VISIBLE_STEPS) {
      lines.push(`<details data-collapsed="true"><summary>${escText(label)} — ${steps.length} steps (collapsed)</summary>`);
      lines.push(...rows);
      lines.push('</details>');
    } else {
      lines.push(...rows);
    }
    lines.push('</section>');
  }
  lines.push('</body>', '</html>', '');
  return lines.join('\n');
}

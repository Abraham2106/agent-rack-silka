// @ts-check
// Run-memory text helpers (extracted from the run store module, TRIAGE-A3-SPLIT-WAVE2).
// Pure text/index helpers only; the memory methods and workspace resolution stay in
// the run store. Bodies verbatim; only export prefixes and imports differ.
import { input } from './run-primitives.mjs';
import { redactSecrets } from '../redact.mjs';

// Run-scoped shared memory (SHARED-MEMORY slice): facts are NOT a second
// store. The fact text lives in the existing per-workspace memory store
// (.silka/decisions.jsonl, via memory.mjs); this module keeps only an index
// table (`memory`: factId -> {runId, projectSessionId, eventId, kind,
// createdAt, supersededBy?}) inside runs.json. Provenance rides in the
// memory row's existing `source` ref:
//   run-memory:v1:run=<runId>:project=<projectSessionId>:event=<eventId|->
//     :actor=<actor>:scope=<scope>:at=<iso>        (values URI-encoded)
// memory.mjs has no scope field (its `tags` are path scopes), so per-agent /
// per-user scope is recorded here: index row + source ref, defaulting to
// the acting agent identity (the event actor, else the configured actor).
// Search is lexical over fact text in the local store: distinct query-token
// overlap (score = matched/query tokens), then recency, then factId.
export const RUN_MEMORY_SUMMARY_MAX_BYTES = 1024;
export const memoryFactId = /^[A-Za-z0-9_-]{1,64}$/;
export const memoryScopePattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

/** @typedef {{ factId: string, runId: string, projectSessionId: string, eventId: string | null, kind: string, actor: string, scope: string, createdAt: string, supersededBy?: string | null }} MemoryIndexRow */
/** @typedef {{ replacedBy?: string, status?: string }} MemorySupersessionEntry */
/** @typedef {{ runId: string | null, projectSessionId: string | null, eventId: string | null, actor: string | null, scope: string | null, at: string | null }} ParsedMemorySource */
/** @typedef {{ criterion?: unknown }} RunDecisionView */
/** @typedef {{ source: string, decision?: RunDecisionView | null, replyTo?: string | null, to?: string, eventId: string, text?: unknown }} RunEventView */
/** @typedef {{ status?: string | null, exitCode?: number | string | null }} RunReceiptView */
/** @typedef {{ view: RunEventView, receipt?: RunReceiptView | null }} RunEventRecord */
/**
 * @param {unknown} value
 * @param {number} [max]
 * @returns {string}
 */
export function oneLine(value, max = 120) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}
/**
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
export function truncateBytes(text, max) {
  if (Buffer.byteLength(text, 'utf8') <= max) return text;
  let out = '';
  let bytes = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (bytes + size > max - 3) break;
    out += ch;
    bytes += size;
  }
  return `${out}…`;
}
/**
 * @param {unknown} text
 * @returns {string[]}
 */
export function lexicalTokens(text) {
  const found = String(text ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(found.filter((token) => token.length >= 2))];
}
/**
 * @param {{ runId: string, projectSessionId: string, eventId?: string | null, actor: string, scope: string, at: string }} opts
 * @returns {string}
 */
export function memorySource({ runId, projectSessionId, eventId, actor, scope, at }) {
  const enc = /** @param {unknown} value @returns {string} */ (value) => encodeURIComponent(String(value ?? '-'));
  return `run-memory:v1:run=${enc(runId)}:project=${enc(projectSessionId)}`
    + `:event=${enc(eventId ?? '-')}:actor=${enc(actor)}:scope=${enc(scope)}:at=${enc(at)}`;
}
/**
 * @param {unknown} source
 * @returns {ParsedMemorySource | null}
 */
export function parseMemorySource(source) {
  if (typeof source !== 'string' || !source.startsWith('run-memory:v1:')) return null;
  /** @type {Record<string, string>} */
  const out = {};
  for (const part of source.slice('run-memory:v1:'.length).split(':')) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    try { out[part.slice(0, eq)] = decodeURIComponent(part.slice(eq + 1)); } catch { return null; }
  }
  const value = /** @param {string} key @returns {string | null} */ (key) => (out[key] && out[key] !== '-' ? out[key] : null);
  return { runId: value('run'), projectSessionId: value('project'), eventId: value('event'),
    actor: value('actor'), scope: value('scope'), at: value('at') };
}
/**
 * @param {unknown} value
 * @returns {string}
 */
export function cleanActorScope(value) {
  const clean = String(value ?? '').trim();
  if (!clean || clean.length > 64 || /[\u0000-\u001f\u007f]/.test(clean)) throw input();
  return clean;
}
/**
 * @param {MemoryIndexRow | null | undefined} row
 * @param {MemorySupersessionEntry | null | undefined} entry
 * @returns {boolean}
 */
export function isSuperseded(row, entry) {
  return Boolean(row?.supersededBy || entry?.replacedBy || entry?.status === 'reemplazada');
}
/**
 * @param {MemoryIndexRow | null | undefined} row
 * @param {MemorySupersessionEntry | null | undefined} entry
 * @returns {string | null}
 */
export function supersededByOf(row, entry) {
  return row?.supersededBy || entry?.replacedBy || null;
}
// Deterministic run summary template (no model call): mission identity,
// settled checkpoints (= accepted decisions, the only settlement the run
// store records), receipts, accepted criteria, unanswered participant
// events as pending, and the last event. Capped at 1024 bytes by bytes.
/**
 * @param {string} runId
 * @param {string} projectSessionId
 * @param {RunEventRecord[]} records
 * @returns {string}
 */
export function deriveRunSummary(runId, projectSessionId, records) {
  const receipts = records.filter((r) => r.view.source === 'runtime');
  const decisions = records.filter((r) => r.view.decision);
  const answered = new Set(records.map((r) => r.view.replyTo).filter(Boolean));
  const pending = records.filter((r) => r.view.source === 'participant'
    && (r.view.to === 'dot' || r.view.to === 'worker') && !answered.has(r.view.eventId));
  const receiptText = receipts.map((r) => `${r.receipt?.status ?? 'unknown'}/${r.receipt?.exitCode ?? '?'}`).join(',');
  const lines = [
    `Mission run ${runId} (project ${projectSessionId}): ${records.length} events.`,
    `Checkpoints settled: ${decisions.length} accepted decision(s).`,
    `Receipts: ${receipts.length}${receipts.length ? ` [${receiptText}]` : ''}.`,
    `Accepted decisions: ${decisions.length}.`,
    ...decisions.slice(0, 6).map((r) => `- ${oneLine(r.view.decision?.criterion, 140)}`),
    ...(decisions.length > 6 ? [`- (+${decisions.length - 6} more)`] : []),
    `Pending: ${pending.length} unanswered participant event(s)`
      + `${pending.length ? ` [${pending.slice(0, 4).map((r) => String(r.view.eventId).slice(0, 8)).join(',')}]` : ''}.`,
  ];
  const last = records[records.length - 1];
  lines.push(last
    ? `Last event: ${last.view.eventId} ${last.view.source} ${oneLine(last.view.text, 120)}`
    : 'Last event: none.');
  return truncateBytes(redactSecrets(lines.join('\n')), RUN_MEMORY_SUMMARY_MAX_BYTES);
}

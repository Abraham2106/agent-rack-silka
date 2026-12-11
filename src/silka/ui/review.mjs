import { clip } from '../format.mjs';
import { isSilkaError } from '../codemode/errors.mjs';
import { createReviewService } from '../review/service.mjs';
import { readTaskLogRef } from '../tasks/log-store.mjs';
import { getTask } from '../tasks/store.mjs';
import { readConversation } from '../transcript.mjs';
import { segLine } from './paint.mjs';
import { palette } from './theme.mjs';

/**
 * @typedef {{ severity: string, file: string, motivo: string }} ReviewFinding
 */
/**
 * @typedef {{ status?: string, sinRevision?: boolean, reviewer?: string | null, model?: string | null, reason?: string, findings: ReviewFinding[], worktreeAlterado?: boolean }} ReviewSummary
 */
/**
 * @typedef {{ id: string, title?: string, state?: string, version: number, risk?: string, gates?: string | number, declared?: unknown, agentSaid?: { notes?: string, from?: string, openQuestions?: string[] }, evidence?: Array<{ kind: string, ok?: boolean, cmd?: string }>, files?: string[], outOfScope?: string[], diffStats?: { added: number, removed: number }, verifyRef?: string | null, review?: ReviewSummary | null, sessionId?: string | null }} InboxItem
 */
/**
 * @typedef {{ text: string, color: string, refresh: boolean, staleCard?: InboxItem }} ReviewBanner
 */

/**
 * @param {import('./workspace-worker.mjs').UiSession | null | undefined} session
 * @param {{ cwd?: string } & Record<string, unknown> | null | undefined} board
 * @returns {string}
 */
export function reviewWorkspace(session, board) {
  if (session?.workspace) return session.workspace;
  if (board?.cwd) return board.cwd;
  return process.cwd();
}

/**
 * @param {string} workspace
 * @returns {{ svc: ReturnType<typeof import('../review/service.mjs').createReviewService>, items: InboxItem[] }}
 */
export function loadReviewInbox(workspace) {
  const svc = createReviewService(workspace, { actor: 'human' });
  return { svc, items: /** @type {InboxItem[]} */ (svc.inbox()) };
}

/**
 * @template T
 * @param {T[]} items
 * @param {number} index
 * @param {number} visibleRows
 * @returns {{ start: number, at: number, rows: T[] }}
 */
export function inboxWindow(items, index, visibleRows) {
  const total = items.length;
  const vis = Math.max(1, visibleRows);
  const at = Math.min(Math.max(0, index), Math.max(0, total - 1));
  const start = Math.min(Math.max(0, at - Math.floor(vis / 2)), Math.max(0, total - vis));
  return { start, at, rows: items.slice(start, start + vis) };
}

/**
 * @param {InboxItem} item
 * @param {{ selected?: boolean, width?: number }} [opts]
 * @returns {string}
 */
export function formatInboxRow(item, { selected = false, width = 96 } = {}) {
  const risk = String(item.risk || '?');
  const gates = String(item.gates || '?');
  const stats = item.diffStats ? `+${item.diffStats.added}/-${item.diffStats.removed}` : '';
  const rv = item.review;
  const revTag = !rv ? '' : rv.sinRevision ? 'rv:— ' : rv.findings?.length ? `rv:${rv.findings.length}${rv.findings.some((f) => f.severity === 'grave') ? '!' : ''} ` : 'rv:0 ';
  const head = `${selected ? '▸' : ' '} ${risk.padEnd(5)} ${gates} v${item.version} ${stats} ${revTag}`;
  const title = clip(item.title || item.id, Math.max(8, width - head.length));
  return head + title;
}

/**
 * @param {InboxItem[]} items
 * @param {number} index
 * @param {number} height
 * @returns {{ lines: string[], at: number }}
 */
export function inboxListLines(items, index, height) {
  const vis = Math.max(1, height - 4);
  const { start, at, rows } = inboxWindow(items, index, vis);
  /** @type {string[]} */
  const lines = [];
  if (!items.length) {
    lines.push('Review inbox is empty.');
    return { lines, at: 0 };
  }
  for (let i = 0; i < rows.length; i += 1) {
    const sel = start + i === at;
    lines.push(formatInboxRow(/** @type {InboxItem} */ (rows[i]), { selected: sel }));
  }
  if (items.length > vis) lines.push(`  (${at + 1}/${items.length})`);
  return { lines, at };
}

/**
 * Load diff stats and log references on demand; list cards omit the full diff (FR-RV-05).
 * @param {string} workspace
 * @param {InboxItem} item
 * @param {{ logMax?: number, transcriptMax?: number }} [opts]
 * @returns {string[]}
 */
export function reviewDetailLines(workspace, item, { logMax = 14, transcriptMax = 5 } = {}) {
  /** @type {string[]} */
  const lines = [];
  lines.push(`${item.id}  ·  ${item.title || ''}`);
  lines.push(`risk ${item.risk}  gates ${item.gates}  v${item.version}  ${item.state || ''}`);
  if (item.declared) lines.push(`delivery: ${clip(String(item.declared), 220)}`);
  if (item.files?.length) lines.push(`files: ${item.files.slice(0, 10).join(', ')}`);
  if (item.outOfScope?.length) lines.push(`out of scope: ${item.outOfScope.join(', ')}`);
  const notes = item.agentSaid?.notes;
  if (notes) lines.push(`agent (${item.agentSaid?.from || 'agent'}): ${clip(notes, 240)}`);
  for (const q of (item.agentSaid?.openQuestions || []).slice(0, 4)) {
    lines.push(`? ${clip(q, 120)}`);
  }
  const stats = item.diffStats;
  if (stats) lines.push(`diff summary: +${stats.added} -${stats.removed}`);

  // review-guardrails: display escaped automated review findings.
  const review = item.review;
  if (review) {
    if (review.sinRevision) {
      lines.push(`no automated review${review.reason ? `: ${clip(review.reason, 160)}` : ''}`);
    } else {
      lines.push(`automated review (${review.reviewer || '?'}${review.model ? ` ${review.model}` : ''}): ${review.findings.length} finding(s)`);
    }
    if (review.worktreeAlterado) lines.push('warning: the reviewer changed the worktree; the review was discarded');
    for (const f of (review.findings || []).slice(0, 10)) {
      lines.push(`  [${f.severity}] ${clip(f.file, 60)} — ${clip(f.motivo, 110)}`);
    }
  }

  if (item.id && !String(item.id).startsWith('wave:')) {
    const task = getTask(workspace, item.id);
    const summary = (/** @type {{ diff?: { summary?: unknown } } | undefined} */ (task?.card))?.diff?.summary;
    if (summary) {
      lines.push('git stat:');
      for (const line of String(summary).split('\n').slice(0, 10)) {
        if (line.trim()) lines.push(`  ${clip(line, 110)}`);
      }
    }
  }

  for (const ev of (item.evidence || []).slice(0, 6)) {
    const bit = `${ev.kind}: ${ev.ok ? 'ok' : 'fail'}${ev.cmd ? ` ${ev.cmd}` : ''}`;
    lines.push(`evidence ${bit}`);
  }

  if (item.verifyRef) {
    try {
      const log = readTaskLogRef(item.verifyRef, workspace);
      lines.push(`log ${item.verifyRef}:`);
      for (const line of log.split('\n').slice(0, logMax)) {
        if (line.trim()) lines.push(`  ${clip(line, 116)}`);
      }
    } catch {
      lines.push(`log: ${item.verifyRef} (unavailable)`);
    }
  }

  if (item.sessionId) {
    try {
      const events = readConversation(item.sessionId, { tasks: [], sessions: [] });
      if (events.length) {
        lines.push('recent transcript:');
        for (const ev of events.slice(-transcriptMax)) {
          const text = clip(ev.text || ev.summary || ev.kind || '', 96);
          lines.push(`  ${ev.role || ev.author || ev.kind || '?'}: ${text}`);
        }
      }
    } catch {
      lines.push(`session: ${item.sessionId}`);
    }
  }
  return lines;
}

/**
 * @param {unknown} err
 * @returns {ReviewBanner}
 */
export function reviewBannerFromError(err) {
  if (!isSilkaError(err)) {
    return { text: err instanceof Error ? err.message : String(err), color: 'red', refresh: false };
  }
  const silkaErr = /** @type {{ code?: string, message?: string, card?: InboxItem }} */ (err);
  if (silkaErr.code === 'E_STALE') {
    return { text: 'The card changed; the inbox was refreshed.', color: 'yellow', refresh: true, staleCard: silkaErr.card };
  }
  return { text: `${silkaErr.code}: ${silkaErr.message}`, color: 'red', refresh: false };
}

/**
 * @param {string} action
 * @param {{ noop?: boolean } | null | undefined} res
 * @returns {ReviewBanner}
 */
export function reviewBannerFromResult(action, res) {
  if (res?.noop) return { text: `${action}: no changes (already applied).`, color: 'yellow', refresh: false };
  return { text: `${action}: applied.`, color: 'green', refresh: true };
}

/**
 * @param {number} width
 * @returns {import('./paint.mjs').Seg[]}
 */
export function reviewFooterKeys(width) {
  /** @type {Array<[string, string]>} */
  const keys = [
    ['↑↓', 'select'],
    ['a', 'approve'],
    ['x', 'reject'],
    ['d', 'discard'],
    ['enter', 'details'],
    ['r', 'refresh'],
    ['esc', 'back'],
  ];
  /** @type {import('./paint.mjs').Seg[]} */
  const segs = [];
  let used = 0;
  for (const [key, label] of keys) {
    const len = key.length + label.length + 4;
    if (used + len > width) break;
    segs.push({ text: key, color: palette.steelDim, bold: true }, { text: ` ${label}   `, color: palette.muted });
    used += len;
  }
  return segs;
}

/**
 * @param {import('./paint.mjs').InkH} h
 * @param {import('./paint.mjs').InkComponent} Box
 * @param {import('./paint.mjs').InkComponent} Text
 * @param {{ height: number, columns: number, items: InboxItem[], index: number }} opts
 * @returns {unknown}
 */
export function renderReviewInbox(h, Box, Text, { height, columns, items, index }) {
  const { lines } = inboxListLines(items, index, height);
  return h(
    Box,
    { flexGrow: 1, height, borderStyle: 'single', borderColor: 'gray', paddingX: 1, flexDirection: 'column', overflow: 'hidden' },
    h(Text, { bold: true }, 'Review inbox'),
    ...lines.map((line, i) => h(
      Text,
      {
        key: `rv-${i}`,
        wrap: 'truncate',
        bold: line.startsWith('▸'),
        color: line.startsWith('▸') ? palette.ink : palette.steelDim,
      },
      clip(line, columns - 4),
    )),
  );
}

/**
 * @param {import('./paint.mjs').InkH} h
 * @param {import('./paint.mjs').InkComponent} Box
 * @param {import('./paint.mjs').InkComponent} Text
 * @param {{ height: number, columns: number, lines: string[] }} opts
 * @returns {unknown}
 */
export function renderReviewDetail(h, Box, Text, { height, columns, lines }) {
  const shown = (lines || []).slice(0, Math.max(1, height - 3));
  return h(
    Box,
    { flexGrow: 1, height, borderStyle: 'single', borderColor: 'gray', paddingX: 1, flexDirection: 'column', overflow: 'hidden' },
    h(Text, { bold: true }, 'Review details'),
    ...shown.map((line, index) => h(
      Text,
      { key: `rvd-${index}`, wrap: 'truncate', dimColor: line.startsWith('  ') },
      clip(line, columns - 4),
    )),
  );
}

/**
 * @param {import('./paint.mjs').InkH} h
 * @param {import('./paint.mjs').InkComponent} Text
 * @param {string} mode
 * @param {number} width
 * @returns {unknown}
 */
export function reviewComposerLine(h, Text, mode, width) {
  /** @type {Record<string, string>} */
  const hints = {
    review: 'Review · ↑↓ select · a approve · x reject with note · d discard · enter details · r refresh · esc back',
    'review-detail': 'Details · enter or esc returns to the inbox',
    'review-reject': 'Rejection note · enter sends to the same session · esc cancels',
  };
  return segLine(h, Text, [{ text: clip(hints[mode] || hints.review, width), color: palette.muted }], 'rv-hint');
}
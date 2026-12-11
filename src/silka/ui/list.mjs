import { clip, formatDuration, isBusy, originLabel, promptPreview, shortId, statusIcon } from '../format.mjs';
import { segLine } from './paint.mjs';
import { agentColor, animOn, c, palette, shimmerSegments, SPINNER, statusTone } from './theme.mjs';

/**
 * @typedef {{ session: import('./workspace-worker.mjs').UiSession, depth: number }} OrderedSession
 */
/**
 * @typedef {{ model?: string, prompt?: string, steeredFrom?: string }} SessionMeta
 */
/**
 * @typedef {{ from?: string, depth?: number, parentSessionId?: string }} SessionOrigin
 */
/**
 * @typedef {{ id: string, author?: string, text: string, status?: string, now?: boolean, error?: string }} QueueItem
 */
/**
 * @typedef {{ ok: boolean, until: number }} SessionFlash
 */

/**
 * List viewport: render only the rows around the selection.
 * @param {OrderedSession[]} ordered
 * @param {string | null | undefined} selectedId
 * @param {number} room
 * @returns {{ start: number, visibleCount: number, rows: OrderedSession[] }}
 */
export function sessionWindow(ordered, selectedId, room) {
  const visibleCount = Math.max(1, Math.floor(room / 3));
  let selectedIndex = ordered.findIndex((item) => item.session.sessionId === selectedId);
  if (selectedIndex < 0) selectedIndex = 0;
  let start = 0;
  if (ordered.length > visibleCount) {
    start = Math.min(Math.max(0, selectedIndex - Math.floor(visibleCount / 2)), ordered.length - visibleCount);
  }
  return {
    start,
    visibleCount,
    rows: ordered.slice(start, start + visibleCount),
  };
}

/**
 * @param {import('./paint.mjs').InkH} h
 * @param {import('./paint.mjs').InkComponent} Box
 * @param {import('./paint.mjs').InkComponent} Text
 * @param {{ ordered: OrderedSession[], selectedId?: string | null, meta: Record<string, SessionMeta>, models: Record<string, string>, origins: Record<string, SessionOrigin>, noted: Set<string>, hotIds: Set<string>, queues: Record<string, QueueItem[]>, width: number, height: number, frame?: number, flashes?: Record<string, SessionFlash> }} opts
 * @returns {unknown}
 */
export function renderSessionList(h, Box, Text, {
  ordered, selectedId, meta, models, origins, noted, hotIds, queues, width, height,
  frame = 0, flashes = {},
}) {
  const anim = animOn();
  const inner = Math.max(8, width - 4);
  const room = Math.max(1, height - 2);
  const windowed = sessionWindow(ordered, selectedId, room);
  const rows = windowed.rows.map(({ session, depth }) => {
    const active = selectedId === session.sessionId;
    const info = meta[session.sessionId] || {};
    const model = info.model || models[session.agentId] || '';
    const origin = originLabel(origins[session.sessionId]);
    const tone = agentColor(session.agentId);
    const indent = depth ? `${'  '.repeat(Math.min(depth, 3))}↳ ` : '';
    // Status symbols: ⏳ queue · ✉ note · ⚠ conflict.
    const marks = /** @type {import('./paint.mjs').Seg[]} */ ([
      queues[session.sessionId]?.length ? { text: ' ⏳', color: palette.run } : null,
      noted.has(session.sessionId) ? { text: ' ✉', color: palette.edge } : null,
      hotIds.has(session.sessionId) ? { text: ' ⚠', color: palette.bad } : null,
      { text: ' ' },
    ].filter(Boolean));
    // Pulse the bar briefly in green on completion or red on failure.
    const flash = flashes[session.sessionId];
    const pulse = flash && anim ? (Math.floor(frame / 2) % 2 === 0) : Boolean(flash);
    const bar = flash
      ? { text: pulse ? ' █' : ' ▌', color: flash.ok ? palette.ok : palette.bad }
      : active ? { text: ' ▌', color: tone } : { text: '  ' };
    const busy = isBusy(session.status);
    const icon = busy && anim ? SPINNER[(frame + depth * 3) % SPINNER.length] : statusIcon(session.status);
    const head = [
      bar,
      { text: indent, color: palette.rule },
      { text: `${icon} `, color: flash ? (flash.ok ? palette.ok : palette.bad) : statusTone(session.status) },
      ...(busy && anim
        ? shimmerSegments(session.agentId, frame, active ? tone : palette.steelDim, palette.gem).map((seg) => ({ ...seg, bold: active }))
        : [{ text: session.agentId, color: flash ? (flash.ok ? palette.ok : palette.bad) : tone, bold: active || Boolean(flash), dim: !active && !flash }]),
      ...marks,
      { text: clip(`  ${formatDuration(session)} · ${origin}`, Math.max(0, inner - session.agentId.length - indent.length - 4)), color: palette.muted },
    ];
    const preview = info.steeredFrom
      ? `↳ ${shortId(info.steeredFrom)} · ${promptPreview(info.prompt || session.summary || '') || 'continue work'}`
      : [model, promptPreview(info.prompt || session.summary || '')].filter(Boolean).join(' · ') || 'no prompt';
    const sub = [bar, { text: `  ${clip(preview, inner - 2)}`, color: active ? palette.steelDim : palette.rule }];
    return h(
      Box,
      { key: session.sessionId, flexDirection: 'column' },
      segLine(h, Text, head, 'h'),
      segLine(h, Text, sub, 's'),
      h(Text, { key: 'air' }, ' '),
    );
  });
  const title = ordered.length > windowed.visibleCount
    ? `taller  ${windowed.start + 1}–${windowed.start + windowed.rows.length} de ${ordered.length}`
    : 'taller';
  // A thin right border separates the list from the chat.
  return h(
    Box,
    {
      width, height, flexDirection: 'column', overflow: 'hidden',
      borderStyle: 'single', borderColor: c(palette.rule), borderTop: false, borderBottom: false, borderLeft: false,
    },
    segLine(h, Text, [{ text: `  ${title}`, color: palette.muted, bold: true }], 'title'),
    h(Text, { key: 'tgap' }, ' '),
    ordered.length
      ? rows
      : segLine(h, Text, [{ text: '  No sessions yet.', color: palette.steelDim }], 'empty'),
  );
}

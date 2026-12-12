// Small pieces of paint for Ink: color segments, logo, animated status line.
import { agentColor, animOn, c, gradientSegments, logoRows, palette, shimmerSegments, SPINNER, VERBS } from './theme.mjs';

/** @typedef {{ text: string, color?: string, backgroundColor?: string, bold?: boolean, dim?: boolean }} Seg */
/** @typedef {(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => unknown} InkH */
/** @typedef {unknown} InkComponent */

/**
 * A line made of segments [{text, color, backgroundColor, bold, dim}].
 * @param {InkH} h @param {InkComponent} Text @param {Seg[]} segs @param {string} [key] @returns {unknown}
 */
export function segLine(h, Text, segs, key) {
  return h(
    Text,
    { key, wrap: 'truncate' },
    ...segs.map((s, i) => h(Text, {
      key: i,
      color: c(s.color),
      backgroundColor: c(s.backgroundColor),
      bold: s.bold,
      dimColor: s.dim,
    }, s.text)),
  );
}

/**
 * Brand text with degraded logo.
 * @param {string} [text] @returns {Seg[]}
 */
function wordmark(text = 'silka') {
  return gradientSegments(text, palette.edge, palette.gem).map((s) => ({ ...s, bold: true }));
}

/**
 * Welcome / empty status screen: big logo + name + what to do.
 * @param {InkH} h @param {InkComponent} Box @param {InkComponent} Text
 * @param {{ width: number, height: number, hint: string }} opts @returns {unknown}
 */
export function renderSplash(h, Box, Text, { width, height, hint }) {
  const logoW = width >= 70 && height >= 32 ? 64 : width >= 40 && height >= 18 ? 32 : 0;
  const rows = logoW ? logoRows(logoW) : [];
  /** @param {number} n @returns {string} */
  const pad = (n) => ' '.repeat(Math.max(0, n));
  const left = Math.floor((width - (rows[0]?.length || 20)) / 2);
  const lines = [
    ...rows.map((segs, i) => segLine(h, Text, [{ text: pad(left) }, ...segs], `l${i}`)),
    h(Text, { key: 'gap1' }, ' '),
    segLine(h, Text, [{ text: pad(Math.floor((width - 5) / 2)) }, ...wordmark()], 'wm'),
    segLine(h, Text, [{ text: pad(Math.floor((width - 33) / 2)) }, { text: 'One workspace, many agents.', color: palette.steelDim }], 'tag'),
    h(Text, { key: 'gap2' }, ' '),
    segLine(h, Text, [{ text: pad(Math.floor((width - String(hint).length) / 2)) }, { text: hint, color: palette.muted }], 'hint'),
  ];
  const top = Math.max(0, Math.floor((height - lines.length) / 2));
  return h(Box, { width, height, flexDirection: 'column', overflow: 'hidden' }, ...Array.from({ length: top }, (_, i) => h(Text, { key: `t${i}` }, ' ')), ...lines);
}

/**
 * Live line of active agent, like Claude Code: spinner, verb with glow,
 * time and tool in progress. No animation (NO_COLOR / SILKA_NO_ANIM) is fixed.
 * @param {{ frame: number, agent: string, elapsed: string, tool: string }} opts @returns {Seg[]}
 */
export function activityLine({ frame, agent, elapsed, tool }) {
  const anim = animOn();
  const spin = anim ? SPINNER[frame % SPINNER.length] : '✻';
  const verb = `${VERBS[Math.floor(frame / 30) % VERBS.length]}…`;
  const color = agentColor(agent);
  return [
    { text: `${spin} `, color },
    ...(anim ? shimmerSegments(verb, frame) : [{ text: verb, color: palette.steelDim }]),
    { text: `  ${elapsed}`, color: palette.muted },
    ...(tool ? [{ text: '  ·  ', color: palette.rule }, { text: tool, color: palette.steelDim }] : []),
    { text: '   ctrl+enter interrumpe', color: palette.rule },
  ];
}

/** @param {Array<[string, string]>} keys @param {number} width @returns {Seg[]} */
export function keyHints(keys, width) {
  /** @type {Seg[]} */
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

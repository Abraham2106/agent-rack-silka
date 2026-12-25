// The icons of the page. Their animations live in icons.css.
import { s } from './dom.js';

// pathLength=1 lets stroke-dashoffset draw any line without measuring it.
const line = (name, d) => s(`path.${name}`, { d, pathLength: 1 });
const draw = (box, cls, ...paths) => s(`svg.${cls}`, { viewBox: box, 'aria-hidden': 'true' }, paths.map(([name, d]) => line(name, d)));
const dot = (name, cx, cy, r) => s(`circle.${name}`, { cx, cy, r });

/** The face of an agent. Its state comes from outside: data-face = open | scan | happy | shut | cross, and data-state on the card. */
export const bot = () => s('svg.bot', { viewBox: '0 0 44 36', 'aria-hidden': 'true' },
  s('g.antenna', {}, s('path', { d: 'M22 1v-4' }), dot('tip-dot', 22, -5, 2.6)),
  s('rect', { x: 1, y: 1, width: 42, height: 34, rx: 10 }),
  s('g.eyes', {}, s('g.open', {}, dot('eye', 15, 18, 3.3), dot('eye', 29, 18, 3.3)), s('path.happy', { d: 'M11 20q4-6 8 0M25 20q4-6 8 0' }), s('path.shut', { d: 'M11 19h7M26 19h7' }), s('path.cross', { d: 'M12 15l6 6m0-6-6 6M26 15l6 6m0-6-6 6' })),
  s('path.smile', { d: 'M16 26q6 5 12 0' }), s('path.frown', { d: 'M16 29q6-4 12 0' }), s('path.flat', { d: 'M19 27h6' }),
  s('g.keys', {}, s('path.k1', { d: 'M12 29h4' }), s('path.k2', { d: 'M20 29h4' }), s('path.k3', { d: 'M28 29h4' })),
  s('g.pondering', {}, dot('d1', 16, 28, 1.9), dot('d2', 22, 28, 1.9), dot('d3', 28, 28, 1.9)),
  s('g.doze', {}, s('path.z1', { d: 'M30 9h4l-4 4h4' }), s('path.z2', { d: 'M36 4h3l-3 3h3' })),
  s('path.handoff', { d: 'M31 23h5l3 3v7h-8z' }),
  s('path.beam', { d: 'M5 7h34' }));
const SHEET = 'M4 1h8.5L19 7.5V21a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V3a2 2 0 0 1 2-2z';
/** A document of the log. Its stamp (.ring, .yes, .no) lands when it arrives. */
export const sheet = () => s('svg.sheet-icon', { viewBox: '0 0 21 24', 'aria-hidden': 'true' },
  line('paper', SHEET), line('text', 'M6 11.5h9M6 15h9M6 18.5h5'),
  s('g.stamp', {}, dot('ring', 10.5, 14.5, 6), line('yes', 'M5.5 14.5l3.5 3.5 6.5-7'), line('no', 'M6.5 11l8 8m0-8l-8 8')));
const SHIELD = 'M22 2C16 6 9 8 3 8v16c0 12 8 20 19 24 11-4 19-12 19-24V8c-6 0-13-2-19-6z';
/** A step of a turn: ask, act, say, good, bad and check. */
const ICONS = {
  ask: ['0 0 54 46', ['shape', 'M9 3h36a6 6 0 0 1 6 6v20a6 6 0 0 1-6 6H21l-9 8v-8H9a6 6 0 0 1-6-6V9a6 6 0 0 1 6-6z'], ['ink.l1', 'M14 14h24'], ['ink.l2', 'M14 23h18']],
  act: ['0 0 54 46', ['shape', 'M8 4h38a5 5 0 0 1 5 5v28a5 5 0 0 1-5 5H8a5 5 0 0 1-5-5V9a5 5 0 0 1 5-5z'], ['ink.l1', 'M13 15h28'], ['ink.l2', 'M13 23h22'], ['ink.l3', 'M13 31h20'], ['caret', 'M39 27v8']],
  say: ['0 0 54 46', ['shape', 'M14 39a11 11 0 0 1-3.5-21.4A13 13 0 0 1 34 9.5 10.5 10.5 0 0 1 46 21a9.3 9.3 0 0 1-3 18z'], ['ink.l1', 'M18 18h15'], ['ink.l2', 'M18 25h21'], ['ink.l3', 'M18 32h14']],
  good: ['-5 0 54 50', ['shape', SHIELD], ['ink.l1', 'M14 25l6 6 11-12']],
  bad: ['-5 0 54 50', ['shape', SHIELD], ['ink.l1', 'M15 18l14 14'], ['ink.l2', 'M29 18L15 32']],
  check: ['-5 0 54 50', ['shape', SHIELD], ['ink.l1', 'M13 22h.01'], ['ink.l2', 'M21 22h.01'], ['ink.l3', 'M29 22h.01'], ['lens', 'M31 37a7 7 0 1 0 14 0a7 7 0 1 0-14 0M43 42l5 5']],
};
export const glyph = kind => { const icon = draw(ICONS[kind][0], 'glyph', ...ICONS[kind].slice(1)); icon.classList.add(`g-${kind}`); return icon; };
/** The shield of the gate; .gate.busy while Silka runs tests. */
export const shield = () => s('svg.shield', { viewBox: '0 0 44 50', 'aria-hidden': 'true' }, s('path', { d: SHIELD }), line('tested', 'M14 25l6 6 11-12'), s('g.sweep', {}, s('path.beam', { d: 'M9 25h26' })));
/** The stop of the gate: .port[data-state="failed"]. */
export const stop = () => s('svg', { viewBox: '0 0 28 28', 'aria-hidden': 'true' }, s('circle', { cx: 14, cy: 14, r: 14 }), line('halt', 'M9.5 9.5l9 9m0-9l-9 9'));
/** The final delivery; .goal.done when the team finished. */
export const parcel = () => s('svg', { viewBox: '0 0 21 26', 'aria-hidden': 'true' }, s('path.sheet', { d: SHEET }), line('tape', 'M2 6.5h15'), dot('seal', 10.5, 14.5, 6.5), line('check', 'M7 14.5l2.5 2.5 4.5-5'));
/** Who reads the log. */
export const person = () => s('svg.person', { viewBox: '0 0 34 38', 'aria-hidden': 'true' }, s('g.head', {}, s('circle', { cx: 17, cy: 10, r: 8 }), s('g.gaze', {}, dot('eye', 14, 11, 1.3), dot('eye', 20, 11, 1.3))), s('path', { d: 'M2 36v-3a11 11 0 0 1 11-11h8a11 11 0 0 1 11 11v3z', 'stroke-linejoin': 'round' }));

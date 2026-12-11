import { cellRatio, markGrid, renderMark, SILKA_PALETTE, trimGrid } from './logo.mjs';

/**
 * @typedef {Record<string, string | undefined>} ThemeEnv
 */
/**
 * @typedef {{ text: string, color: string }} ColorSeg
 */
// Silka theme: The whole TUI color comes out of here.
// Palette taken from the logo (steel axes + violet edge and ring). Ink/chalk fade on their own
// 256 or 16 colors according to the terminal; here we only respect NO_COLOR and SILKA_NO_ANIM.

// They are called for each painted segment; reading processs.env is expensive (in Windows each access
// see the environment block), so with processs.env is calculated only once.
/** @type {boolean | undefined} */
let colorCache;
/** @type {boolean | undefined} */
let animCache;

/**
 * @param {ThemeEnv} [env]
 * @returns {boolean}
 */
export function colorOn(env = process.env) {
  if (env === process.env && colorCache !== undefined) return colorCache;
  const on = !('NO_COLOR' in env) && env.SILKA_NO_COLOR !== '1' && env.TERM !== 'dumb';
  if (env === process.env) colorCache = on;
  return on;
}

/**
 * @param {ThemeEnv} [env]
 * @returns {boolean}
 */
export function animOn(env = process.env) {
  if (env === process.env && animCache !== undefined) return animCache;
  const on = colorOn(env) && env.SILKA_NO_ANIM !== '1' && env.CI === undefined;
  if (env === process.env) animCache = on;
  return on;
}

// Antigravity CLI visual language: clear text on coal, the user's prompt in
// Grisaceous blue, tools with yellow name and olive vineyard, links in blue.
export const palette = {
  ink: '#E4E4E7',      // agent text
  prompt: '#AFC0E8',   // "> what the user wrote"
  tool: '#E5C07B',     // tool name
  dot: '#C6C98A',      // ● tool vignette ok
  args: '#A1A1AA',     // arguments (in parentheses)
  link: '#6CB6FF',     // rutas y referencias
  muted: '#8B8B94',    // metadatos, "Thought for…", ayudas
  rule: '#4A4A53',     // lines and separators
  title: '#8AB4F8',    // "Silka 0.1.0"
  ok: '#C6C98A',
  run: '#E5C07B',
  bad: '#E06C75',
  // compatibility with the rest of the TUI
  steel: '#E4E4E7',
  steelDim: '#A1A1AA',
  edge: '#AFC0E8',
  ring: '#4C8DF6',
  gem: '#E5C07B',
};

/** A color fixed by harness: the author is recognized without reading the name. */
export const agentColors = {
  claude: '#D97757',
  codex: '#10A37F',
  cursor: '#60A5FA',
  opencode: '#F59E0B',
  tú: '#F5F3FF',
};

/**
 * @param {string} [_agent]
 * @returns {string}
 */
export function agentColor(_agent) {
  return palette.ink;
}

/**
 * @param {string} status
 * @returns {string}
 */
export function statusTone(status) {
  if (status === 'running' || status === 'cancelling') return palette.run;
  if (status === 'failed') return palette.bad;
  if (status === 'cancelled') return palette.muted;
  return palette.ok;
}

/**
 * `c(color)` returns the color or undefined if NO_COLOR. Use it in all Ink's props.
 * @param {string | undefined} color
 * @param {ThemeEnv} [env]
 * @returns {string | undefined}
 */
export function c(color, env = process.env) {
  return colorOn(env) ? color : undefined;
}

/**
 * @param {string} hex
 * @returns {[number, number, number]}
 */
function hexToRgb(hex) {
  const n = Number.parseInt(String(hex).replace('#', ''), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
/**
 * @param {[number, number, number]} rgb
 * @returns {string}
 */
function rgbToHex([r, g, b]) {
  return `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
}
/**
 * @param {string} a
 * @param {string} b
 * @param {number} t
 * @returns {string}
 */
export function mix(a, b, t) {
  const x = hexToRgb(a); const y = hexToRgb(b);
  return rgbToHex(/** @type {[number, number, number]} */ (x.map((v, i) => {
    const other = y[i];
    return other === undefined ? v : v + (other - v) * Math.min(1, Math.max(0, t));
  })));
}

/**
 * Text in degraded: one segment by character.
 * @param {string} text
 * @param {string} from
 * @param {string} to
 * @returns {ColorSeg[]}
 */
export function gradientSegments(text, from, to) {
  const chars = [...String(text)];
  return chars.map((ch, i) => ({ text: ch, color: mix(from, to, chars.length > 1 ? i / (chars.length - 1) : 0) }));
}

/**
 * Glow that runs through a text (like the active state of Claude Code).
 * `frame` advances over time; the rest of the text remains in `base`.
 * @param {string} text
 * @param {number} frame
 * @param {string} [base]
 * @param {string} [glow]
 * @returns {ColorSeg[]}
 */
export function shimmerSegments(text, frame, base = palette.steelDim, glow = palette.gem) {
  const chars = [...String(text)];
  const span = chars.length + 6;
  const head = (frame % span) - 3;
  return chars.map((ch, i) => {
    const d = Math.abs(i - head);
    return { text: ch, color: d > 2 ? base : mix(glow, base, d / 3) };
  });
}

/** Spinner verbs: the theme is the workshop (axes, wood), not "Thinking." */
export const VERBS = ['Forjando', 'Afilando', 'Tallando', 'Templando', 'Desbastando', 'Cepillando', 'Ensamblando', 'Puliendo', 'Midiendo', 'Hendiendo'];
export const SPINNER = ['·', '✢', '✳', '✶', '✻', '✽', '✻', '✶', '✳', '✢'];

// ---- logo: two cross-axes and one ring, in half-block pixel art ---------
// It is generated with geometry (not by hand), so scale to any size.
/**
 * Log in rows of segments for Ink: each cell is' ∞ 'with arriba/abajo color,
 * So each character shows 2 vertical pixels (square).
 * @param {number} [width]
 * @param {ThemeEnv} [env]
 * @returns {import('./logo.mjs').LogoSeg[][]}
 */
export function logoRows(width = 64, env = process.env) {
  // 64 × 64 for the main banner; 32 × 32 when there is no place. Original palette of the brand.
  const grid = trimGrid(markGrid(width >= 64 ? 64 : 32));
  return renderMark(grid, { ratio: cellRatio(env), color: colorOn(env), colorOf: (name) => SILKA_PALETTE[name] });
}

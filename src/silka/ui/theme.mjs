import { cellRatio, markGrid, renderMark, SILKA_PALETTE, trimGrid } from './logo.mjs';
// Silka theme: The whole TUI color comes out of here.
// Paleta tomada del logo (hachas acero + filo y anillo violeta). Ink/chalk degradan solos
// 256 or 16 colors according to the terminal; here we only respect NO_COLOR and SILKA_NO_ANIM.

// They are called for each painted segment; reading processs.env is expensive (in Windows each access
// see the environment block), so with processs.env is calculated only once.
let colorCache;
let animCache;

export function colorOn(env = process.env) {
  if (env === process.env && colorCache !== undefined) return colorCache;
  const on = !('NO_COLOR' in env) && env.SILKA_NO_COLOR !== '1' && env.TERM !== 'dumb';
  if (env === process.env) colorCache = on;
  return on;
}

export function animOn(env = process.env) {
  if (env === process.env && animCache !== undefined) return animCache;
  const on = colorOn(env) && env.SILKA_NO_ANIM !== '1' && env.CI === undefined;
  if (env === process.env) animCache = on;
  return on;
}

// Antigravity CLI visual language: clear text on coal, the user's prompt in
// Grisaceous blue, tools with yellow name and olive vineyard, links in blue.
export const palette = {
  ink: '#E4E4E7',      // texto del agente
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

export function agentColor() {
  return palette.ink;
}

export function statusTone(status) {
  if (status === 'running' || status === 'cancelling') return palette.run;
  if (status === 'failed') return palette.bad;
  if (status === 'cancelled') return palette.muted;
  return palette.ok;
}

/** `c(color)` returns the color or undefined if NO_COLOR. Use it in all Ink's props. */
export function c(color, env = process.env) {
  return colorOn(env) ? color : undefined;
}

function hexToRgb(hex) {
  const n = Number.parseInt(String(hex).replace('#', ''), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
function rgbToHex([r, g, b]) {
  return `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
}
export function mix(a, b, t) {
  const x = hexToRgb(a); const y = hexToRgb(b);
  return rgbToHex(x.map((v, i) => v + (y[i] - v) * Math.min(1, Math.max(0, t))));
}

/** Text in degraded: one segment by character. */
export function gradientSegments(text, from, to) {
  const chars = [...String(text)];
  return chars.map((ch, i) => ({ text: ch, color: mix(from, to, chars.length > 1 ? i / (chars.length - 1) : 0) }));
}

/**
 * Glow that runs through a text (like the active state of Claude Code).
 * `frame` advances over time; the rest of the text remains in `base`.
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
const LOGO_STOPS = ['#F2A44C', '#E5534B', '#9B6BF2', '#4C8DF6', '#5FB7E8', '#7EC66B'];
/** A pixel color according to its position: warm up, cold on the sides and down. */
function logoTint(u, v) {
  const t = Math.min(1, Math.max(0, (Math.atan2(v + 1.1, u) / Math.PI)));
  const i = Math.min(LOGO_STOPS.length - 2, Math.floor(t * (LOGO_STOPS.length - 1)));
  return mix(LOGO_STOPS[i], LOGO_STOPS[i + 1], t * (LOGO_STOPS.length - 1) - i);
}

function logoPixel(x, y, W, H) {
  const shape = logoShape(x, y, W, H);
  if (!shape) return null;
  const u = ((x + 0.5) / W) * 2 - 1;
  const v = ((y + 0.5) / H) * 2 - 1;
  return logoTint(u, v);
}

function logoShape(x, y, W, H) {
  const u = ((x + 0.5) / W) * 2 - 1;
  const v = ((y + 0.5) / H) * 2 - 1;
  const r = Math.hypot(u, v);
  if (Math.abs(u) + Math.abs(v) < 0.13) return palette.gem; // gema central
  for (const s of [-1, 1]) {
    // handle: diagonal from the head (above) to the opposite corner (below)
    const ax = s * -0.62; const ay = -0.62; const bx = s * 0.78; const by = 0.9;
    const dx = bx - ax; const dy = by - ay;
    const t = ((u - ax) * dx + (v - ay) * dy) / (dx * dx + dy * dy);
    if (t > -0.12 && t < 1) {
      const px = ax + t * dx; const py = ay + t * dy;
      if (Math.hypot(u - px, v - py) < 0.085) return mix(palette.steel, palette.steelDim, (v + 1) / 2);
    }
    // head: circle sector out, with violet edge on curved edge
    const hx = s * -0.6; const hy = -0.58;
    const d = Math.hypot(u - hx, v - hy);
    const outward = s * (hx - u);
    if (d < 0.42 && outward > -0.02 && Math.abs(v - hy) < 0.36) {
      return d > 0.32 ? palette.edge : mix(palette.steel, palette.steelDim, d / 0.42);
    }
  }
  // ring with cuts where the handles pass (as in the logo)
  if (Math.abs(r - 0.6) < 0.075 && Math.abs(Math.abs(u) - Math.abs(v)) > 0.16) return palette.ring;
  return null;
}

/**
 * Log in rows of segments for Ink: each cell is' ∞ 'with arriba/abajo color,
 * So each character shows 2 vertical pixels (square).
 */
export function logoRows(width = 64, env = process.env) {
  // 64 × 64 for the main banner; 32 × 32 when there is no place. Original palette of the brand.
  const grid = trimGrid(markGrid(width >= 64 ? 64 : 32));
  return renderMark(grid, { ratio: cellRatio(env), color: colorOn(env), colorOf: (name) => SILKA_PALETTE[name] });
}

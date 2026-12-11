// Silka Pixel Mark for the terminal.
// Grids come from the original art (scripts/build-logo.mjs → logo-data.mjs):
//   MARK_64 for the main banner, MARK_32 to reduce spaces.
// Render with a half block (-): each character shows 2 vertical pixels.
// square only if the cell is exactly 1: 2; as not all sources do,
// is re- sampled in vertical according to the actual cell ratio (SILKA_CELL_RATIO,
// alto/ancho, by default 2.0).
import { MARK_32, MARK_64 } from './logo-data.mjs';

/**
 * @typedef {'void' | 'steel' | 'violet' | 'violetMid' | 'violetLight'} SilkaPaletteName
 */
/**
 * @typedef {SilkaPaletteName | null} LogoCell
 */
/**
 * @typedef {{ text: string, color?: string, backgroundColor?: string }} LogoSeg
 */
/**
 * @typedef {{ ratio?: number, colorOf?: (name: SilkaPaletteName) => string | undefined, color?: boolean }} RenderMarkOptions
 */

export const SILKA_PALETTE = {
  void: '#0F0F14',
  steel: '#23232B',
  violet: '#5B2ED9',
  violetMid: '#7B3FF2',
  violetLight: '#A855F7',
};

/** @type {Record<string, SilkaPaletteName>} */
const CODE = { '#': 'steel', o: 'violet', O: 'violetMid', '@': 'violetLight' };

/**
 * @param {string[]} rows
 * @returns {LogoCell[][]}
 */
function parse(rows) {
  return rows.map((line) => [...line].map((ch) => CODE[ch] || null));
}

/**
 * Logical grid (64 or 32) as a color name matrix.
 * @param {number} [size]
 * @returns {LogoCell[][]}
 */
export function markGrid(size = 64) {
  return parse(size >= 64 ? MARK_64 : MARK_32);
}

/**
 * Remove empty rows and columns around (the mark is wider than high).
 * @param {LogoCell[][]} grid
 * @returns {LogoCell[][]}
 */
export function trimGrid(grid) {
  /** @param {LogoCell[] | undefined} row */
  const used = (row) => Boolean(row?.some(Boolean));
  let top = 0; let bottom = grid.length - 1;
  while (top < bottom && !used(grid[top])) top += 1;
  while (bottom > top && !used(grid[bottom])) bottom -= 1;
  const rows = grid.slice(top, bottom + 1);
  let left = (/** @type {LogoCell[]} */ (rows[0])).length; let right = 0;
  for (const row of rows) row.forEach((p, x) => { if (p) { left = Math.min(left, x); right = Math.max(right, x); } });
  return rows.map((row) => row.slice(left, right + 1));
}

/**
 * alto/ancho ratio of the terminal cell.
 * @param {Record<string, string | undefined>} [env]
 * @returns {number}
 */
export function cellRatio(env = process.env) {
  const v = Number(env.SILKA_CELL_RATIO);
  return Number.isFinite(v) && v >= 1.2 && v <= 3 ? v : 2;
}

/**
 * Rows of {text,color,backgroundColor} segments ready for Ink.
 * `colorOf(name)` decides the final color of each pixel.
 * @param {LogoCell[][]} grid
 * @param {RenderMarkOptions} [options]
 * @returns {LogoSeg[][]}
 */
export function renderMark(grid, { ratio = 2, colorOf = (n) => SILKA_PALETTE[n], color = true } = {}) {
  const H = grid.length; const W = grid[0]?.length || 0;
  // vertical sub-pixels so that each logical pixel is seen square with this cell
  const sub = Math.max(2, Math.round((H * 2) / ratio));
  /** @param {number} j @returns {LogoCell[] | undefined} */
  const src = (j) => grid[Math.min(H - 1, Math.floor((j * ratio) / 2))];
  /** @type {LogoSeg[][]} */
  const rows = [];
  for (let j = 0; j < sub; j += 2) {
    const up = src(j); const down = j + 1 < sub ? src(j + 1) : null;
    /** @type {LogoSeg[]} */
    const segs = [];
    for (let x = 0; x < W; x += 1) {
      const t = up?.[x] ? colorOf(/** @type {SilkaPaletteName} */ (up[x])) : null;
      const b = down?.[x] ? colorOf(/** @type {SilkaPaletteName} */ (down[x])) : null;
      if (!color) segs.push({ text: t || b ? '█' : ' ' });
      else if (t && b) segs.push(t === b ? { text: '█', color: t } : { text: '▀', color: t, backgroundColor: b });
      else if (t) segs.push({ text: '▀', color: t });
      else if (b) segs.push({ text: '▄', color: b });
      else segs.push({ text: ' ' });
    }
    rows.push(segs);
  }
  return rows;
}

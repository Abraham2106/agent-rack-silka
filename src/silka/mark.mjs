import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { originLabel } from './origin.mjs';
import { silkaConfigDir } from './paths.mjs';

const MARK = /^\[silka depth=(\d+) from=([^\]]*) nonce=([a-f0-9]{32})\]\s*/;
const ANY_MARK = /^\[silka depth=\d+ from=[^\]]*\]\s*/;

export function markSecretFile() {
  return path.join(silkaConfigDir(), 'mark.secret');
}

/** Secret of the hub. Without it, a mark on the user's prompt does not count. */
export function readMarkSecret() {
  const file = markSecretFile();
  try {
    const text = fs.readFileSync(file, 'utf8').trim();
    if (/^[a-f0-9]{32}$/.test(text)) return text;
  } catch { /* se crea abajo */ }
  const secret = crypto.randomBytes(16).toString('hex');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(file, `${secret}\n`, { flag: 'wx', mode: 0o600 });
    return secret;
  } catch {
    const text = fs.readFileSync(file, 'utf8').trim();
    if (/^[a-f0-9]{32}$/.test(text)) return text;
    throw new Error('I couldn\'t read the silka mark secret.');
  }
}

/**
 * @typedef {{ prompt: string, depth: number | null, from: string | null }} SilkaMark
 */

/**
 * @param {unknown} value
 * @returns {string}
 */
export function sanitizeFrom(value) {
  const clean = String(value ?? '').replace(/[\u0000-\u001f]/g, '').replace(/[\[\]]/g, '').trim();
  return originLabel(clean);
}

/**
 * It only accepts the mark if the nonce is that of the hub. Otherwise, the text is intact.
 * @param {unknown} text
 * @param {string} [secret]
 * @returns {SilkaMark}
 */
export function readSilkaMark(text, secret = readMarkSecret()) {
  const raw = String(text ?? '');
  const match = raw.match(MARK);
  if (!match || match[3] !== secret) return { prompt: raw, depth: null, from: null };
  return {
    prompt: raw.slice(match[0].length),
    depth: Number(match[1]),
    from: sanitizeFrom(match[2]),
  };
}

/**
 * @param {unknown} text
 * @returns {string}
 */
export function stripSilkaMark(text) {
  return String(text ?? '').replace(ANY_MARK, '');
}

export const FINISH_IN_TURN_INSTRUCTION = 'Finish the complete deliverable within this turn and end with the final report as the last message; never end a turn with a progress-only message, because synchronous callers receive that text as the final result.';

/**
 * Append the finish-in-turn rule once. Empty text stays empty (callers validate emptiness themselves).
 * @param {unknown} prompt
 * @returns {string}
 */
export function withFinishInTurnInstruction(prompt) {
  const text = String(prompt ?? '');
  if (!text.trim()) return text;
  if (text.includes(FINISH_IN_TURN_INSTRUCTION)) return text;
  return `${text}\n\n${FINISH_IN_TURN_INSTRUCTION}`;
}

/**
 * @param {unknown} prompt
 * @param {unknown} depth
 * @param {unknown} from
 * @param {string} [secret]
 * @returns {string}
 */
export function stampPrompt(prompt, depth, from, secret = readMarkSecret()) {
  const clean = withFinishInTurnInstruction(stripSilkaMark(prompt));
  const n = Number.isFinite(Number(depth)) ? Math.max(0, Math.floor(Number(depth))) : 0;
  return `[silka depth=${n} from=${sanitizeFrom(from)} nonce=${secret}] ${clean}`;
}

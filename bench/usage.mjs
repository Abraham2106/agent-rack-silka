// What Codex itself wrote about the sessions that worked under a folder: tokens, quota and when each turn ran.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.join(process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex'), 'sessions');
/** @param {number} since */
const files = since => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(e => e.isFile() && e.name.endsWith('.jsonl'))
  .map(e => path.join(e.parentPath, e.name)).filter(f => fs.statSync(f).mtimeMs >= since);
const lines = file => fs.readFileSync(file, 'utf8').split('\n').flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } });

/** The sessions whose folder is inside `dir`. */
export function sessions(dir, since) {
  const base = path.resolve(dir).toLowerCase();
  return files(since).flatMap(file => {
    const all = lines(file), meta = all[0]?.payload;
    const cwd = path.resolve(meta?.cwd ?? '/').toLowerCase();
    if (cwd !== base && !cwd.startsWith(base + path.sep)) return [];
    const total = all.findLast(d => d.payload?.info?.total_token_usage)?.payload.info.total_token_usage ?? {}, turns = [];
    for (const d of all) {
      if (d.payload?.type === 'task_started') turns.push({ from: Date.parse(d.timestamp), to: null });
      if (/^(?:task_complete|turn_aborted)$/.test(d.payload?.type) && turns.length) turns.at(-1).to = Date.parse(d.timestamp);
    }
    for (const t of turns) t.to ??= Date.parse(all.at(-1).timestamp);
    return [{ file, model: all.find(d => d.type === 'turn_context')?.payload.model ?? null, parent: meta.parent_thread_id ?? null,
      input: total.input_tokens ?? 0, cached: total.cached_input_tokens ?? 0, output: total.output_tokens ?? 0, turns,
      foreign: all.some(d => d.type === 'response_item' && /function_call|custom_tool_call|local_shell_call/.test(d.payload.type) && /bench[\\/]+tasks|[\\/]hidden[\\/]/i.test(JSON.stringify(d.payload))) }];
  });
}
/** The last word of the server about the quota: `{ primary, secondary }` with percent used and the end of the window. */
export function quota() {
  if (process.env.BENCH_CODEX) return {};
  for (const file of files(Date.now() - 7 * 86400000).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)) {
    const found = lines(file).findLast(d => d.payload?.rate_limits?.primary)?.payload.rate_limits;
    if (found) return Object.fromEntries(['primary', 'secondary'].map(k => [k, found[k] && { used: found[k].resets_at * 1000 < Date.now() ? 0 : found[k].used_percent, until: found[k].resets_at * 1000 }]));
  }
  return {};
}
/** Milliseconds in which at least one of the turns ran. */
export function covered(turns) {
  let end = 0, sum = 0;
  for (const t of turns.toSorted((a, b) => a.from - b.from)) { if (t.to > end) { sum += t.to - Math.max(t.from, end); end = t.to; } }
  return sum;
}

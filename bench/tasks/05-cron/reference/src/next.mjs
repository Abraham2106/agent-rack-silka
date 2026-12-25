import { parseCron } from './parse.mjs';
const DAY = 86400000, MINUTE = 60000, LIMIT = 2922, read = c => typeof c === 'string' ? parseCron(c) : c, time = d => { const t = d instanceof Date ? d.getTime() : NaN; if (Number.isNaN(t)) throw Error('Not a date'); return t; };
function fits(c, day) { const d = new Date(day); if (!c.month.includes(d.getUTCMonth() + 1)) return false; const a = c.day.includes(d.getUTCDate()), b = c.weekday.includes(d.getUTCDay()); return c.anyDay || c.anyWeekday ? a && b : a || b; }
function find(cron, from, way) {
  const c = read(cron), first = Math.floor(from / DAY) * DAY, turn = l => way > 0 ? l : l.toReversed(), hours = turn(c.hour), minutes = turn(c.minute);
  for (let i = 0; i <= LIMIT; i++) { const day = first + i * way * DAY; if (!fits(c, day)) continue; for (const h of hours) for (const m of minutes) { const t = day + h * 60 * MINUTE + m * MINUTE; if (way > 0 ? t > from : t < from) return Math.abs(t - from) <= LIMIT * DAY ? new Date(t) : null; } } return null;
}
export const next = (cron, after) => find(cron, time(after), 1);
export const previous = (cron, before) => find(cron, time(before), -1);
export function between(cron, from, to, limit = 1000) { const c = read(cron), out = [], end = time(to); let t = time(from) - 1; while (out.length < limit) { const d = find(c, t, 1); if (!d || d.getTime() >= end) break; out.push(d); t = d.getTime(); } return out; }

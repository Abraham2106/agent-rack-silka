import { occurrences } from './conflicts.mjs'; import { DAY, iso, time } from './time.mjs';
const NAMES = 'Sunday Monday Tuesday Wednesday Thursday Friday Saturday'.split(' ');
export function agenda(events, from, to) {
  const all = occurrences(events, from, to), a = time(from), b = time(to), out = [], c = (p, q) => p < q ? -1 : p > q ? 1 : 0;
  for (let d = Math.floor(a / DAY) * DAY; d < b; d += DAY) { const rows = all.filter(o => o.start < d + DAY && (o.end > d || (o.start === o.end && o.start >= d))).map(o => ({ all: o.event.allDay, s: Math.max(o.start, d), e: Math.min(o.end, d + DAY), dot: o.start === o.end, name: o.event.summary.replaceAll(/\r?\n/g, ' ') || '(no title)' })).sort((p, q) => q.all - p.all || (p.all ? c(p.name, q.name) : p.s - q.s || p.e - q.e || c(p.name, q.name))); if (!rows.length) continue; const at = t => t === d + DAY ? '24:00' : iso(t).slice(11, 16); out.push(`${iso(d).slice(0, 10)} ${NAMES[new Date(d).getUTCDay()]}\n` + rows.map(r => '  ' + (r.all ? 'all day   ' : r.dot ? at(r.s) + '      ' : at(r.s) + '-' + at(r.e)) + ' ' + r.name + '\n').join('')); } return out.length ? out.join('\n') : 'Nothing\n';
}

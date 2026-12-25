import { parseCron } from './parse.mjs';
const DAYS = 'Sunday Monday Tuesday Wednesday Thursday Friday Saturday'.split(' '), MONTHS = 'January February March April May June July August September October November December'.split(' ');
const list = l => l.length > 1 ? l.slice(0, -1).join(', ') + ' and ' + l.at(-1) : String(l[0]), two = n => String(n).padStart(2, '0');
export function describe(cron) {
  const c = typeof cron === 'string' ? parseCron(cron) : cron, all = c.hour.length === 24; let text;
  if (c.minute.length === 60) text = 'Every minute' + (all ? '' : ' past hour ' + list(c.hour)); else if (c.minute.length === 1 && c.hour.length === 1) text = `At ${two(c.hour[0])}:${two(c.minute[0])}`; else text = `At minute${c.minute.length > 1 ? 's' : ''} ${list(c.minute)} past ` + (all ? 'every hour' : 'hour ' + list(c.hour));
  const day = c.day.length < 31 && ` on day${c.day.length > 1 ? 's' : ''} ${list(c.day)} of the month`, week = c.weekday.length < 7 && ` on ${list(c.weekday.map(d => DAYS[d]))}`;
  text += day && week ? day + (c.anyDay || c.anyWeekday ? ' and' : ' or') + week : day || week || ''; return text + (c.month.length < 12 ? ' in ' + list(c.month.map(m => MONTHS[m - 1])) : '');
}

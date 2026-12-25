const MONTHS = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' '), DAYS = 'sun mon tue wed thu fri sat'.split(' ');
const FIELDS = [['minute', 0, 59], ['hour', 0, 23], ['day', 1, 31], ['month', 1, 12, MONTHS, 1], ['weekday', 0, 7, DAYS, 0]];
const SHORT = { '@hourly': '0 * * * *', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@weekly': '0 0 * * 0', '@monthly': '0 0 1 * *', '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *' };
export function parseCron(text) {
  const parts = (SHORT[String(text).trim().toLowerCase()] ?? String(text)).trim().split(/[ \t]+/); if (parts.length !== 5) throw Error('Five fields are needed: minute hour day month weekday'); const out = {};
  FIELDS.forEach(([name, low, high, names, first], i) => {
    const bad = () => { throw Error(`Wrong ${name}: ${parts[i]}`); }, value = t => { const k = names ? names.indexOf(t.toLowerCase()) : -1, n = k >= 0 ? k + first : /^\d+$/.test(t) ? Number(t) : bad(); return n >= low && n <= high ? n : bad(); }, found = new Set(), week = name === 'weekday';
    for (const item of parts[i].split(',')) {
      const m = /^(\*|\w+)(?:-(\w+))?(?:\/(\d+))?$/.exec(item); if (!m || (m[1] === '*' && m[2])) bad(); const step = m[3] === undefined ? 1 : Number(m[3]); if (step < 1) bad();
      const a = m[1] === '*' ? low : value(m[1]); let b = m[2] !== undefined ? value(m[2]) : m[1] === '*' || m[3] !== undefined ? (week ? 6 : high) : a; if (b < a) { if (week && m[2] !== undefined) b += 7; else if (m[2] !== undefined) bad(); else b = a; }
      for (let n = a; n <= b; n += step) found.add(week ? n % 7 : n);
    }
    out[name] = [...found].sort((x, y) => x - y);
  });
  return { ...out, anyDay: parts[2][0] === '*', anyWeekday: parts[4][0] === '*' };
}

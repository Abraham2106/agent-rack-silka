const UNITS = [['d', 86400000], ['h', 3600000], ['m', 60000], ['s', 1000], ['ms', 1]];
export function parseDuration(text) {
  const t = String(text).trim(), sign = t[0] === '-' ? -1 : 1, s = sign < 0 ? t.slice(1) : t, N = '(\\d+(?:\\.\\d+)?)', bad = () => { throw Error('Not a duration: ' + text); }; let sum = 0, m = /^(\d+):(\d\d)(?::(\d\d)(\.\d{1,3})?)?$/.exec(s);
  if (m) { const [, a, b, c, f] = m; if (Number(b) > 59 || Number(c ?? 0) > 59) bad(); sum = c === undefined ? (a * 60 + +b) * 1000 : (a * 3600 + b * 60 + +c + Number(f ?? 0)) * 1000; }
  else if ((m = new RegExp(`^P(?:${N}W|(?:${N}D)?(?:T(?=\\d)(?:${N}H)?(?:${N}M)?(?:${N}S)?)?)$`).exec(s))) { if (s === 'P') bad(); const v = m.slice(1), last = v.findLastIndex(x => x !== undefined); v.forEach((x, i) => { if (x === undefined) return; if (x.includes('.') && i < last) bad(); sum += x * [604800000, 86400000, 3600000, 60000, 1000][i]; }); }
  else { m = new RegExp('^' + UNITS.map(([u]) => `(?:${N}${u}(?![a-z])\\s*)?`).join('') + '$').exec(s); if (!s || !m || /^\s/.test(s)) bad(); const v = m.slice(1), last = v.findLastIndex(x => x !== undefined); v.forEach((x, i) => { if (x === undefined) return; if (x.includes('.') && i < last) bad(); sum += x * UNITS[i][1]; }); }
  sum = Math.round(sum * 1000) / 1000; return sum ? sign * sum : 0;
}
export function formatDuration(ms, { parts = 2 } = {}) {
  if (!Number.isFinite(ms)) throw Error('Not a duration'); let n = Math.round(Math.abs(ms)); if (!n) return '0ms'; let first;
  for (; ;) { first = UNITS.findIndex(([, u]) => n >= u); const unit = UNITS[Math.min(first + parts, 5) - 1][1], r = Math.round(n / unit) * unit; if (r === n) break; n = r; }
  const out = []; for (let i = first; i < Math.min(first + parts, 5); i++) { const v = Math.floor(n / UNITS[i][1]); n -= v * UNITS[i][1]; if (v) out.push(v + UNITS[i][0]); } return (ms < 0 ? '-' : '') + out.join(' ');
}

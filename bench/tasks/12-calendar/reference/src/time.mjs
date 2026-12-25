export const DAY = 86400000;
export function time(t) { const n = typeof t === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(t) ? Date.parse(t) : NaN; if (Number.isNaN(n)) throw Error('Not a time: ' + t); return n; }
export const iso = n => new Date(n).toISOString().slice(0, 19) + 'Z';

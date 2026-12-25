const decode = t => t.replaceAll('+', ' ').replace(/(?:%[0-9a-f]{2})+/gi, m => { try { return decodeURIComponent(m); } catch { return m; } }), BAD = new Set(['__proto__', 'constructor', 'prototype']), plain = v => v && typeof v === 'object' && !Array.isArray(v);
export function parseQuery(text) {
  const out = Object.create(null);
  for (const pair of String(text).split('&')) {
    if (!pair) continue; const i = pair.indexOf('='), name = decode(i < 0 ? pair : pair.slice(0, i)), value = i < 0 ? '' : decode(pair.slice(i + 1)); let keys = [name], list = false; const m = /^([^[\]]+)((?:\[[^[\]]*\])+)$/.exec(name);
    if (m) { const inner = m[2].slice(1, -1).split(']['); if (inner.length <= 5 && inner.slice(0, -1).every(Boolean)) { list = inner.at(-1) === ''; if (list) inner.pop(); keys = [m[1], ...inner]; } }
    if (keys.some(k => BAD.has(k))) continue; let o = out; for (const k of keys.slice(0, -1)) o = plain(o[k]) ? o[k] : o[k] = Object.create(null); const k = keys.at(-1), old = o[k];
    if (list) { if (Array.isArray(old)) old.push(value); else o[k] = typeof old === 'string' ? [old, value] : [value]; } else o[k] = old === undefined || plain(old) ? value : Array.isArray(old) ? [...old, value] : [old, value];
  }
  return out;
}
export function formatQuery(object) {
  const out = [], put = (name, v) => { if (v === undefined || v === null) return; if (Array.isArray(v)) for (const x of v) put(name + '[]', x); else if (typeof v === 'object') for (const k of Object.keys(v)) put(`${name}[${encodeURIComponent(k)}]`, v[k]); else out.push(name + '=' + encodeURIComponent(v)); };
  for (const k of Object.keys(object)) put(encodeURIComponent(k), object[k]); return out.join('&');
}

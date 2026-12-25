export function parseCookies(header) {
  const out = Object.create(null);
  for (const part of String(header ?? '').split(';')) { const i = part.indexOf('='); if (i < 0) continue; const name = part.slice(0, i).trim(); let v = part.slice(i + 1).trim(); if (!name || name in out) continue; if (/^".*"$/.test(v) && v.length > 1) v = v.slice(1, -1); try { v = decodeURIComponent(v); } catch { /* as it is */ } out[name] = v; }
  return out;
}
export function formatCookie(name, value, o = {}) {
  if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) throw Error('Wrong name'); for (const k of ['path', 'domain']) if (o[k] !== undefined && /[;\x00-\x1f\x7f]/.test(o[k])) throw Error('Wrong ' + k);
  if (o.maxAge !== undefined && !Number.isInteger(o.maxAge)) throw Error('Wrong maxAge'); const same = { strict: 'Strict', lax: 'Lax', none: 'None' }; if (o.sameSite !== undefined && !Object.hasOwn(same, o.sameSite)) throw Error('Wrong sameSite'); if (o.sameSite === 'none' && !o.secure) throw Error('none needs secure');
  return [name + '=' + encodeURIComponent(value), o.maxAge !== undefined && 'Max-Age=' + o.maxAge, o.expires && 'Expires=' + o.expires.toUTCString(), o.path && 'Path=' + o.path, o.domain && 'Domain=' + o.domain, o.httpOnly && 'HttpOnly', o.secure && 'Secure', o.sameSite && 'SameSite=' + same[o.sameSite]].filter(Boolean).join('; ');
}

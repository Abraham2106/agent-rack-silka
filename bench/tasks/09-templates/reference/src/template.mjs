export class TemplateError extends Error { constructor(message, at, template, cause) { super(`${template}:${at.line}:${at.column}: ${message}`, cause ? { cause } : undefined); this.name = 'TemplateError'; this.line = at.line; this.column = at.column; this.template = template; } }
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }, text = v => v === undefined || v === null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v), empty = v => !v || (Array.isArray(v) && !v.length);
const day = v => new Date(v).toISOString().slice(0, 10);
const FILTERS = { upper: v => text(v).toUpperCase(), lower: v => text(v).toLowerCase(), trim: v => text(v).trim(), json: v => JSON.stringify(v), default: (v, x) => v === undefined || v === null || v === '' ? x : v, join: (v, s = ',') => { if (!Array.isArray(v)) throw Error('join needs a list'); return v.map(text).join(s); }, length: v => v?.length ?? (v && typeof v === 'object' ? Object.keys(v).length : 0), cut: (v, n, end = '…') => { const t = text(v); return t.length > n ? t.slice(0, n) + end : t; }, date: day };
const get = (v, k) => v === undefined || v === null ? undefined : (typeof v === 'string' || Array.isArray(v)) && k === 'length' ? v.length : Object.hasOwn(Object(v), k) ? v[k] : undefined;
/** The marks of a text, with the white space around them already removed. */
function marks(source, fail) {
  const out = []; let i = 0, line = 1, from = 0, start = 0; const at = p => { for (; from < p; from++) if (source[from] === '\n') { line++; start = from + 1; } return { line, column: p - start + 1 }; };
  while (i < source.length) {
    let p = source.indexOf('{{', i); if (p < 0) p = source.length; if (p > i) out.push({ text: source.slice(i, p) }); if (p === source.length) break; const where = at(p);
    if (source.startsWith('{{{{raw}}}}', p)) { const e = source.indexOf('{{{{/raw}}}}', p); if (e < 0) fail('raw does not close', where); out.push({ text: source.slice(p + 11, e), raw: true }); i = e + 12; continue; }
    const three = source.startsWith('{{{', p); let k = p + (three ? 3 : 2); const left = source[k] === '~'; if (left) k++; const comment = source[k] === '!', close = three ? '}}}' : '}}'; let e = k, q = '';
    for (; e < source.length; e++) { const c = source[e]; if (q) { if (c === '\\') e++; else if (c === q) q = ''; continue; } if (!comment && (c === '"' || c === "'")) q = c; else if (source.startsWith(close, e)) break; } if (e >= source.length) fail('The mark does not close', where);
    let body = source.slice(k, e); const right = body.endsWith('~'); if (right) body = body.slice(0, -1); i = e + close.length; body = body.trim(); out.push({ mark: body, three, left, right, at: where, block: !three && /^(?:[#\/!>]|else\b)/.test(body) });
  }
  out.forEach((m, n) => {
    if (m.mark === undefined) return; const a = out[n - 1], b = out[n + 1], ta = a ? a.now ?? a.text : '', tb = b?.text;
    if (m.block && (!a || (a.text !== undefined && !a.raw)) && (!b || (b.text !== undefined && !b.raw))) { const l = /(^|\n)([ \t]*)$/.exec(a ? a.text : ''), r = /^[ \t]*(\r?\n|$)/.exec(b ? tb : ''); if (l && (l[1] || n <= 1) && r && (r[1] || n >= out.length - 2)) { m.indent = m.mark[0] === '>' ? l[2] : ''; m.cutA = a ? l[2].length : 0; m.cutB = r[0].length; } } void ta;
  });
  out.forEach((m, n) => { if (m.mark === undefined) return; const a = out[n - 1], b = out[n + 1]; if (a?.text !== undefined && !a.raw) { if (m.left) a.end = 'all'; else if (m.cutA) a.end = m.cutA; } if (b?.text !== undefined && !b.raw) { if (m.right) b.start = 'all'; else if (m.cutB) b.start = m.cutB; } });
  for (const t of out) if (t.text !== undefined && !t.raw) { let v = t.text; if (t.end === 'all') v = v.trimEnd(); else if (t.end) v = v.slice(0, v.length - t.end); if (t.start === 'all') v = v.trimStart(); else if (t.start) v = v.slice(Math.min(t.start, v.length)); t.text = v; }
  return out;
}
function words(s, bad) { const out = []; let i = 0; while (i < s.length) { if (/\s/.test(s[i])) { i++; continue; } if (s[i] === '"' || s[i] === "'") { let v = '', k = i + 1; for (; s[k] !== s[i]; k++) { if (k >= s.length) bad('The text does not close'); if (s[k] === '\\') k++; v += s[k]; } i = k + 1; out.push({ v }); continue; } const m = /^(?:-?\d+(?:\.\d+)?(?![\w.])|[A-Za-z_$][\w$-]*(?:\.[\w$-]+)*|==|!=|<=|>=|[<>|()=,])/.exec(s.slice(i)); if (!m) bad('Unexpected ' + s[i]); i += m[0].length; const w = m[0]; out.push(/^-?\d/.test(w) ? { v: Number(w) } : /^[A-Za-z_$]/.test(w) ? ['true', 'false', 'null'].includes(w) ? { v: JSON.parse(w) } : { path: w } : { op: w }); } return out; }
export function compile(source, { filters = {}, partials = {}, name = 'template' } = {}) {
  const made = new Map(), body = build(source, name, true); return data => body({ data, names: null, loop: null }, 0);
  function build(src, own, main) {
    const fail = (m, at, cause) => { throw new TemplateError(m, at, own, cause); }, list = marks(src, fail); let p = 0;
    const parser = (s, at) => {
      const bad = m => fail(m, at), t = words(s, bad); let i = 0; const op = o => t[i]?.op === o, word = w => t[i]?.path === w;
      const value = () => { const w = t[i++]; if (!w || w.op) bad('A value is missing'); if ('v' in w) return () => w.v; const [first, ...rest] = w.path.split('.'); return s => { let v, n = s.names; for (; n; n = n.up) if (n.name === first) break; v = n ? n.value : first === 'loop' && s.loop ? s.loop : get(s.data, first); for (const k of rest) v = get(v, k); return v; }; };
      const piped = () => { let f = value(); while (op('|')) { i++; const n = t[i++]?.path, use = n && (Object.hasOwn(filters, n) ? filters[n] : Object.hasOwn(FILTERS, n) ? FILTERS[n] : null); if (!use) bad('Unknown filter ' + n); const args = []; while (t[i] && !t[i].op && !(bare && ['and', 'or'].includes(t[i].path))) args.push(value()); const g = f; f = s => { try { return use(g(s), ...args.map(a => a(s))); } catch (e) { if (e instanceof TemplateError) throw e; return fail(String(e?.message ?? e), at, e); } }; } return f; }; let bare = false;
      const or = () => { let a = and(); while (word('or')) { i++; const x = a, b = and(); a = s => !empty(x(s)) || !empty(b(s)); } return a; }, and = () => { let a = not(); while (word('and')) { i++; const x = a, b = not(); a = s => !empty(x(s)) && !empty(b(s)); } return a; }, not = () => { if (word('not')) { i++; const a = not(); return s => empty(a(s)); } return compare(); };
      const side = () => { if (!op('(')) return value(); i++; const save = i; let f; try { f = piped(); if (!op(')')) throw 0; } catch { i = save; f = or(); } if (!op(')')) bad('A ) is missing'); i++; return f; };
      const compare = () => { const a = side(), o = t[i]?.op; if (!['==', '!=', '<', '<=', '>', '>='].includes(o)) return a; i++; const b = side(); return s => { const x = a(s), y = b(s); return o === '==' ? x === y : o === '!=' ? x !== y : o === '<' ? x < y : o === '<=' ? x <= y : o === '>' ? x > y : x >= y; }; };
      const end = f => { if (i < t.length) bad('Not expected in the mark'); return f; }; return { expr: () => end(piped()), cond: () => { bare = true; return end(or()); }, t, piped, end, get i() { return i; }, set i(v) { i = v; }, op };
    };
    const inScope = parts => (s, d) => { const inner = { ...s }; let out = ''; for (const f of parts) out += f(inner, d); return out; };
    function block(until, open) {
      const parts = [];
      for (; ;) {
        if (p >= list.length) { if (open) fail('The block does not close', open); return inScope(parts); } const m = list[p]; if (m.text !== undefined) { p++; const t = m.text; if (t) parts.push(() => t); continue; } const b = m.mark, at = m.at; if (until && (b[0] === '/' || /^else\b/.test(b)) && !m.three) { return inScope(parts); } p++;
        if (m.three) { const f = parser(b, at).expr(); parts.push(s => text(f(s))); continue; } if (b[0] === '!') continue; if (b[0] === '/' || /^else\b/.test(b)) fail('Nothing is open here', at);
        if (b[0] === '>') { parts.push(partial(b.slice(1), m)); continue; }
        if (b[0] === '#') {
          const [, kind, rest] = /^#(\w*)\s*([\s\S]*)$/.exec(b);
          if (kind === 'set') { const q = parser(rest, at), n = q.t[0]?.path; if (!n || n.includes('.') || q.t[1]?.op !== '=') fail('It has to be: name = expression', at); q.i = 2; const f = q.expr(); parts.push(s => { s.names = { name: n, value: f(s), up: s.names }; return ''; }); continue; }
          if (kind === 'if') { const cases = []; let no = null, cond = parser(rest, at).cond(); for (; ;) { const inside = block(true, at), e = list[p++]; if (cond) cases.push([cond, inside]); else no = inside; if (e.mark === '/if') break; const elif = /^else\s+if\b([\s\S]*)$/.exec(e.mark); if (!cond || (!elif && e.mark !== 'else')) fail('Not expected here', e.at); cond = elif ? parser(elif[1], e.at).cond() : null; } parts.push((s, d) => { for (const [c, f] of cases) if (!empty(c(s))) return f(s, d); return no ? no(s, d) : ''; }); continue; }
          if (kind === 'each') {
            const q = parser(rest, at), f = q.piped === undefined ? null : (() => { const k = q.t.findLastIndex(w => w.path === 'as'); if (k < 1) fail('It has to be: each list as item', at); const tail = q.t.splice(k); return { f: q.expr(), tail }; })(), [, item, comma, index, more] = f.tail; if (!item?.path || item.path.includes('.') || more || (comma && (comma.op !== ',' || !index?.path || index.path.includes('.')))) fail('It has to be: each list as item, index', at);
            const inside = block(true, at); let e = list[p++], no = null; if (e.mark === 'else') { no = block(true, at); e = list[p++]; } if (e.mark !== '/each') fail('Not expected here', e.at);
            parts.push((s, d) => { const v = f.f(s); if (v !== undefined && v !== null && typeof v !== 'object') fail('each needs a list or an object', at); const all = Array.isArray(v) ? v.map((x, i) => [i, x]) : v ? Object.entries(v) : []; if (!all.length) return no ? no(s, d) : ''; let out = ''; all.forEach(([k, x], i) => { let names = { name: item.path, value: x, up: s.names }; if (index) names = { name: index.path, value: k, up: names }; out += inside({ data: s.data, names, loop: { first: !i, last: i === all.length - 1, index: i, length: all.length, parent: s.loop ?? undefined } }, d); }); return out; }); continue;
          } fail('Unknown block ' + kind, at);
        }
        const f = parser(b, at).expr(); parts.push(s => text(f(s)).replace(/[&<>"']/g, c => ESC[c]));
      }
    }
    function partial(b, m) {
      const q = parser(b, m.at), n = q.t[0]?.path, args = []; if (!n || !Object.hasOwn(partials, n)) { if (main) fail('Unknown partial ' + n, m.at); return () => fail('Unknown partial ' + n, m.at); } q.i = 1; while (q.i < q.t.length) { const k = q.t[q.i]?.path; if (!k || q.t[q.i + 1]?.op !== '=') fail('It has to be: name=value', m.at); q.i += 2; args.push([k, q.piped()]); }
      return (s, d) => { if (d >= 100) fail('Too many levels', m.at); if (!made.has(n)) made.set(n, build(partials[n], n, false)); let names = s.names; for (const [k, f] of args) names = { name: k, value: f(s), up: names }; const out = made.get(n)({ ...s, names }, d + 1); return m.indent ? out.replace(/^(?=[^\r\n])/gm, m.indent) : out; };
    }
    return block(false);
  }
}

const split = t => t.match(/[^\n]*\n|[^\n]+$/g) ?? [];
/** Myers with the trace of each distance: [start of a, end of a, start of b, end of b] of what changes. */
function changes(a, b) {
  let s = 0, ea = a.length, eb = b.length; while (s < ea && s < eb && a[s] === b[s]) s++; while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  const n = ea - s, m = eb - s, max = n + m, v = new Int32Array(2 * max + 3), trace = [], z = max + 1, ids = new Map(), id = l => { if (!ids.has(l)) ids.set(l, ids.size); return ids.get(l); }, x1 = Int32Array.from(a.slice(s, ea), id), y1 = Int32Array.from(b.slice(s, eb), id);
  let d = 0; done: for (; d <= max; d++) { for (let k = -d; k <= d; k += 2) { let x = k === -d || (k !== d && v[z + k - 1] < v[z + k + 1]) ? v[z + k + 1] : v[z + k - 1] + 1, y = x - k; while (x < n && y < m && x1[x] === y1[y]) { x++; y++; } v[z + k] = x; if (x >= n && y >= m) { trace.push(v.slice(z - d - 1, z + d + 2)); break done; } } trace.push(v.slice(z - d - 1, z + d + 2)); }
  const gone = new Uint8Array(a.length), fresh = new Uint8Array(b.length); let x = n, y = m;
  for (; d > 0; d--) { const p = trace[d - 1], get = k => p[k + d], k = x - y, down = k === -d || (k !== d && (Math.abs(k - 1) > d - 1 ? -1 : get(k - 1)) < (Math.abs(k + 1) > d - 1 ? -1 : get(k + 1))), pk = down ? k + 1 : k - 1, px = get(pk), py = px - pk; if (down) fresh[s + py] = 1; else gone[s + px] = 1; x = px; y = py; }
  const out = []; let i = 0, j = 0; while (i < a.length || j < b.length) { if (!gone[i] && !fresh[j] && i < a.length && j < b.length) { i++; j++; continue; } const c = [i, i, j, j]; while (i < a.length && gone[i] || j < b.length && fresh[j]) { if (i < a.length && gone[i]) i++; else j++; } c[1] = i; c[3] = j; out.push(c); } return out;
}
export function diffLines(a, b) { const x = split(a), y = split(b), out = []; let i = 0; for (const [s, e, t, f] of changes(x, y)) { if (s > i) out.push({ type: 'same', lines: x.slice(i, s) }); if (e > s) out.push({ type: 'remove', lines: x.slice(s, e) }); if (f > t) out.push({ type: 'add', lines: y.slice(t, f) }); i = e; } if (i < x.length) out.push({ type: 'same', lines: x.slice(i) }); return out; }
const NONE = '\\ No newline at end of file\n', range = (s, n) => n === 1 ? String(s + 1) : (n ? s + 1 : s) + ',' + n, put = (c, l) => c + l + (l.endsWith('\n') ? '' : '\n' + NONE);
export function unified(a, b, { from = 'a', to = 'b', context = 3 } = {}) {
  const x = split(a), y = split(b), groups = []; for (const c of changes(x, y)) { const g = groups.at(-1); if (g && c[0] - g.at(-1)[1] <= 2 * context) g.push(c); else groups.push([c]); } if (!groups.length) return ''; let out = `--- ${from}\n+++ ${to}\n`;
  for (const g of groups) { const s = Math.max(0, g[0][0] - context), e = Math.min(x.length, g.at(-1)[1] + context), t = g[0][2] - (g[0][0] - s), f = g.at(-1)[3] + (e - g.at(-1)[1]); out += `@@ -${range(s, e - s)} +${range(t, f - t)} @@\n`; let i = s; for (const [p, q, r, u] of g) { for (; i < p; i++) out += put(' ', x[i]); for (; i < q; i++) out += put('-', x[i]); for (let k = r; k < u; k++) out += put('+', y[k]); } for (; i < e; i++) out += put(' ', x[i]); } return out;
}
function parse(patch) {
  const l = split(patch), hunks = []; let i = 0; const bad = () => { throw Error('Damaged patch at line ' + (i + 1)); };
  while (i < l.length) {
    if (/^--- /.test(l[i]) && /^\+\+\+ /.test(l[i + 1] ?? '')) { i += 2; if (!/^@@/.test(l[i] ?? '')) bad(); continue; } const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@.*\n?$/.exec(l[i]); if (!m) bad(); let a = Number(m[2] ?? 1), b = Number(m[4] ?? 1); const h = { a: Number(m[1]) - (a ? 1 : 0), b: Number(m[3]) - (b ? 1 : 0), lines: [] }; i++;
    while (a > 0 || b > 0 || l[i]?.[0] === '\\') { const c = l[i]?.[0]; if (c === '\\') { const q = h.lines.at(-1); if (!q) bad(); q.text = q.text.replace(/\n$/, ''); i++; continue; } if (!c || !' -+'.includes(c) || !l[i].endsWith('\n')) bad(); if (c !== '+') a--; if (c !== '-') b--; if (a < 0 || b < 0) bad(); h.lines.push({ c, text: l[i].slice(1) }); i++; } hunks.push(h);
  } return hunks;
}
export function applyPatch(text, patch, { fuzz = 0 } = {}) {
  const x = split(text), out = []; let done = 0, move = 0;
  parse(patch).forEach((h, k) => {
    const old = h.lines.filter(l => l.c !== '+'), top = h.lines.findIndex(l => l.c !== ' '), tail = h.lines.length - 1 - h.lines.findLastIndex(l => l.c !== ' '), hits = (at, f) => at >= done && at + old.length <= x.length && old.every((l, i) => (i < Math.min(f, top) || i >= old.length - Math.min(f, tail)) || x[at + i] === l.text); let at = -1;
    search: for (let f = 0; f <= fuzz; f++) for (let d = 0; d <= x.length + Math.abs(h.a + move); d++) for (const p of d ? [h.a + move - d, h.a + move + d] : [h.a + move]) if (hits(p, f)) { at = p; break search; } if (at < 0) throw Object.assign(Error(`Group ${k + 1} does not fit`), { hunk: k + 1 });
    out.push(...x.slice(done, at)); let i = at; for (const l of h.lines) if (l.c === '+') out.push(l.text); else { if (l.c === ' ') out.push(x[i]); i++; } done = i; move = at - h.a;
  }); return [...out, ...x.slice(done)].join('');
}
export function invert(patch) {
  if (!patch) return ''; const hs = parse(patch), m = /^--- (.*)\n\+\+\+ (.*)\n/.exec(patch); let out = m ? `--- ${m[2]}\n+++ ${m[1]}\n` : '';
  for (const h of hs) { const count = c => h.lines.filter(l => l.c !== c).length; out += `@@ -${range(h.b, count('-'))} +${range(h.a, count('+'))} @@\n`; let minus = [], plus = []; const flush = () => { out += minus.map(t => put('-', t)).join('') + plus.map(t => put('+', t)).join(''); minus = []; plus = []; }; for (const l of h.lines) if (l.c === ' ') { flush(); out += put(' ', l.text); } else (l.c === '+' ? minus : plus).push(l.text); flush(); } return out;
}
export function merge(base, mine, theirs, { mine: nm = 'mine', theirs: nt = 'theirs' } = {}) {
  const o = split(base), sides = [split(mine), split(theirs)], all = sides.flatMap((l, w) => changes(o, l).map(c => ({ s: c[0], e: c[1], t: c[2], f: c[3], w }))).sort((p, q) => p.s - q.s || p.e - q.e), groups = [];
  for (const c of all) { const g = groups.at(-1); if (g && c.s <= g.e) { g.e = Math.max(g.e, c.e); g.c.push(c); } else groups.push({ s: c.s, e: c.e, c: [c] }); } const out = []; let i = 0, conflicts = 0; const line = () => { if (out.length && !out.at(-1).endsWith('\n')) out[out.length - 1] += '\n'; };
  for (const g of groups) {
    out.push(...o.slice(i, g.s)); i = g.e; const take = w => { const c = g.c.filter(x => x.w === w); return c.length ? sides[w].slice(c[0].t - (c[0].s - g.s), c.at(-1).f + (g.e - c.at(-1).e)) : null; }, a = take(0), b = take(1); if (!a || !b || (a.length === b.length && a.every((l, k) => l === b[k]))) { out.push(...a ?? b); continue; }
    let p = 0, q = 0; while (p < a.length && p < b.length && a[p] === b[p]) p++; while (q < a.length - p && q < b.length - p && a.at(-1 - q) === b.at(-1 - q)) q++; out.push(...a.slice(0, p)); line(); out.push(`<<<<<<< ${nm}\n`, ...a.slice(p, a.length - q)); line(); out.push('=======\n', ...b.slice(p, b.length - q)); line(); out.push(`>>>>>>> ${nt}\n`, ...a.slice(a.length - q)); conflicts++;
  } out.push(...o.slice(i)); return { text: out.join(''), conflicts };
}

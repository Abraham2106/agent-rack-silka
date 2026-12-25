const esc = s => s.replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]), PUNCT = /[!-/:-@[-`{-~]/, LETTER = /[\p{L}\p{N}]/u;
const FENCE = /^(`{3,})[ \t]*([^\s`]*)[ \t]*$/, HEAD = /^(#{1,6})[ \t]+(.*)$/, RULE = /^[ \t]*([-*_])(?:[ \t]*\1){2,}[ \t]*$/, ITEM = /^( *)(?:([-*+])|(\d{1,9})([.)]))( +|$)/, QUOTE = /^>/;
const safe = a => { const s = /^([a-z][a-z0-9+.-]*):/i.exec(a.replace(/[\x00-\x20\x7f]/g, '')); return !s || /^(?:https?|mailto)$/i.test(s[1]); };
export function render(text) { return blocks(text.replaceAll('\r\n', '\n').split('\n'), { ids: new Set() }).map(b => b.html).join(''); }
function cells(line) { let t = line.trim(); if (t[0] === '|') t = t.slice(1); const out = ['']; for (let i = 0; i < t.length; i++) if (t[i] === '\\' && t[i + 1] === '|') { out[out.length - 1] += '|'; i++; } else if (t[i] === '\\' && i + 1 < t.length) out[out.length - 1] += t[i] + t[++i]; else if (t[i] === '|') { if (i < t.length - 1) out.push(''); } else out[out.length - 1] += t[i]; return out.map(c => c.trim()); }
function table(lines, i) { if (!lines[i]?.includes('|') || !/^[ \t|:-]*-[ \t|:-]*$/.test(lines[i + 1] ?? '')) return null; const h = cells(lines[i]), m = cells(lines[i + 1]); return h.length === m.length && m.every(c => /^:?-+:?$/.test(c)) ? { h, m } : null; }
const starts = l => FENCE.test(l) || HEAD.test(l) || RULE.test(l) || QUOTE.test(l) || ((m => m && (!m[3] || m[3] === '1') && m[5])(ITEM.exec(l)) );
function blocks(lines, ctx) {
  const out = []; let i = 0;
  while (i < lines.length) {
    const line = lines[i]; let m;
    if (!line.trim()) { i++; continue; }
    if ((m = FENCE.exec(line))) { const body = []; for (i++; i < lines.length; i++) { const e = /^(`{3,})[ \t]*$/.exec(lines[i]); if (e && e[1].length >= m[1].length) break; body.push(lines[i]); } if (i >= lines.length && body.at(-1) === '') body.pop(); i++; out.push({ html: `<pre><code${m[2] ? ` class="language-${esc(m[2])}"` : ''}>${body.map(l => esc(l) + '\n').join('')}</code></pre>\n` }); continue; }
    if ((m = HEAD.exec(line))) { const t = m[2].replace(/(?:^|[ \t]+)#+[ \t]*$/, '').trim(), n = inline(t), base = n.plain.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'section'; let id = base; for (let k = 2; ctx.ids.has(id); k++) id = base + '-' + k; ctx.ids.add(id); out.push({ html: `<h${m[1].length} id="${id}">${n.html}</h${m[1].length}>\n` }); i++; continue; }
    if (RULE.test(line)) { out.push({ html: '<hr>\n' }); i++; continue; }
    if (QUOTE.test(line)) { const body = []; while (i < lines.length && QUOTE.test(lines[i])) body.push(lines[i++].replace(/^> ?/, '')); out.push({ html: `<blockquote>\n${blocks(body, ctx).map(b => b.html).join('')}</blockquote>\n` }); continue; }
    if ((m = ITEM.exec(line))) { const r = list(lines, i, ctx); out.push({ html: r.html }); i = r.i; continue; }
    const t = table(lines, i);
    if (t) {
      const style = t.m.map(c => c.endsWith(':') ? c[0] === ':' ? 'center' : 'right' : c[0] === ':' ? 'left' : ''), row = (tag, cs) => '<tr>' + style.map((s, k) => `<${tag}${s ? ` style="text-align:${s}"` : ''}>${inline(cs[k] ?? '').html}</${tag}>`).join('') + '</tr>\n'; let body = '';
      for (i += 2; i < lines.length && lines[i].includes('|'); i++) body += row('td', cells(lines[i])); out.push({ html: `<table>\n<thead>\n${row('th', t.h)}</thead>\n${body ? `<tbody>\n${body}</tbody>\n` : ''}</table>\n` }); continue;
    }
    const p = [line]; for (i++; i < lines.length && lines[i].trim() && !starts(lines[i]); i++) p.push(lines[i]);
    const joined = p.map((l, k) => { const s = l.replace(/^[ \t]+/, ''); if (k === p.length - 1) return s.replace(/[ \t]+$/, ''); return / {2,}$/.test(s) ? s.trimEnd() + '\u0000\n' : /(?:^|[^\\])(?:\\\\)*\\$/.test(s) ? s.slice(0, -1) + '\u0000\n' : s.trimEnd() + '\n'; }).join('');
    const html = inline(joined).html.replaceAll('\u0000', '<br>'); out.push({ html: `<p>${html}</p>\n`, tight: html });
  }
  return out;
}
function list(lines, i, ctx) {
  const first = ITEM.exec(lines[i]), kind = m => m[2] ?? m[4], items = []; let loose = false;
  for (; ;) {
    const m = ITEM.exec(lines[i] ?? ''); if (!m || kind(m) !== kind(first) || RULE.test(lines[i])) break; const width = m[0].length + (m[5] ? 0 : 1), body = [lines[i].slice(m[0].length)]; let blank = 0, fence = false; i++;
    for (; i < lines.length; i++) { if (!lines[i].trim()) { blank++; body.push(''); continue; } if (/^ */.exec(lines[i])[0].length < width) break; if (FENCE.test(body.at(-1))) fence = !fence; if (blank) loose ||= true; blank = 0; body.push(lines[i].slice(width)); } void fence;
    while (body.length > 1 && body.at(-1) === '') body.pop(); items.push({ body, blank }); const n = ITEM.exec(lines[i] ?? ''); if (blank && n && kind(n) === kind(first) && !RULE.test(lines[i])) loose = true;
  }
  const inside = items.map(x => blocks(x.body, ctx)), tag = first[2] ? 'ul' : 'ol', start = first[3] && Number(first[3]) !== 1 ? ` start="${Number(first[3])}"` : '';
  return { i, html: `<${tag}${start}>\n${inside.map(b => `<li>${loose ? b.map(x => x.html).join('') : b.map((x, k) => x.tight === undefined ? x.html : x.tight + (b.length > 1 && k < b.length ? '\n' : '')).join('')}</li>\n`).join('')}</${tag}>\n` };
}
function inline(s) {
  const n = s.length, out = []; const ticks = new Map(); for (const m of s.matchAll(/`+/g)) { if (!ticks.has(m[0].length)) ticks.set(m[0].length, []); ticks.get(m[0].length).push(m.index); } const cursor = new Map();
  const push = (html, plain) => out.push({ html, plain }); let word = ''; const flush = () => { if (word) { push(esc(word), word); word = ''; } }; const open = [];
  for (let i = 0; i < n;) {
    const c = s[i];
    if (c === '\\' && i + 1 < n && PUNCT.test(s[i + 1])) { word += s[i + 1]; i += 2; continue; }
    if (c === '`') { let k = i; while (s[k] === '`') k++; const len = k - i, all = ticks.get(len) ?? []; let at = cursor.get(len) ?? 0; while (at < all.length && all[at] < k) at++; cursor.set(len, at); if (at < all.length) { let t = s.slice(k, all[at]).replaceAll('\n', ' '); if (/^ .* $/.test(t) && t.trim()) t = t.slice(1, -1); flush(); push(`<code>${esc(t)}</code>`, t); i = all[at] + len; } else { word += s.slice(i, k); i = k; } continue; }
    if (c === '<') { const m = /^<(https?:\/\/[^\s<>]*)>/i.exec(s.slice(i, i + 2100)); if (m) { flush(); push(`<a href="${esc(m[1])}">${esc(m[1])}</a>`, m[1]); i += m[0].length; continue; } }
    if (c === '[' || (c === '!' && s[i + 1] === '[')) { flush(); const image = c === '!'; open.push({ at: out.length, image, dead: false }); push(image ? '![' : '[', image ? '![' : '['); i += image ? 2 : 1; continue; }
    if (c === ']' && open.length) { flush(); const o = open.pop(), a = o.dead ? null : address(s, i + 1); if (a) { const inner = finish(out.splice(o.at).slice(1)), ok = safe(a.href), title = a.title === undefined ? '' : ` title="${esc(a.title)}"`; if (o.image) push(ok ? `<img src="${esc(a.href)}" alt="${esc(inner.plain)}"${title}>` : esc(inner.plain), inner.plain); else { push(ok ? `<a href="${esc(a.href)}"${title}>${inner.html}</a>` : inner.html, inner.plain); for (const x of open) if (!x.image) x.dead = true; } i = a.end; continue; } word += ']'; i++; continue; }
    if ('*_~'.includes(c)) { let k = i; while (s[k] === c) k++; const len = k - i, before = i ? s[i - 1] : ' ', after = s[k] ?? ' '; let canOpen = !/\s/.test(after), canClose = !/\s/.test(before); if (c === '_') { const l = LETTER.test(before), r = LETTER.test(after); if (l) canOpen = false; if (r) canClose = false; } flush(); if (c === '~' && len !== 2) push(s.slice(i, k), s.slice(i, k)); else out.push({ mark: c, n: len, canOpen, canClose, left: '', right: '' }); i = k; continue; }
    word += c; i++;
  }
  flush(); return finish(out);
}
function finish(l) {
  const stack = [], low = { '*': 0, '_': 0, '~': 0 };
  for (const t of l) {
    if (!t.mark) continue;
    if (t.canClose) while (t.n) { let k = stack.length - 1; while (k >= low[t.mark] && stack[k].mark !== t.mark) k--; if (k < low[t.mark]) { low[t.mark] = t.canOpen ? stack.length : stack.length; break; } const o = stack[k], two = t.mark === '~' || (o.n >= 2 && t.n >= 2), tag = t.mark === '~' ? 'del' : two ? 'strong' : 'em', size = two ? 2 : 1; o.right = `<${tag}>` + o.right; t.left += `</${tag}>`; o.n -= size; t.n -= size; stack.length = o.n ? k + 1 : k; for (const c in low) low[c] = Math.min(low[c], stack.length); }
    if (t.n && t.canOpen) stack.push(t);
  }
  return { html: l.map(t => t.mark ? t.left + t.mark.repeat(t.n) + t.right : t.html).join(''), plain: l.map(t => t.mark ? t.mark.repeat(t.n) : t.plain).join('') };
}
function address(s, i) {
  if (s[i] !== '(') return null; let k = i + 1, deep = 0, href = ''; for (; k < s.length && k < i + 2000; k++) { const c = s[k]; if (c === ' ' || c === '\n' || c === '\t') break; if (c === '\\' && PUNCT.test(s[k + 1] ?? '')) { href += s[++k]; continue; } if (c === '(') deep++; if (c === ')' && deep-- === 0) return { href, end: k + 1 }; href += c; }
  const m = /^\s+"((?:[^"\\]|\\[\s\S])*)"\s*\)/.exec(s.slice(k, k + 2000)); return m && deep === 0 ? { href, title: m[1].replace(/\\([!-/:-@[-`{-~])/g, '$1'), end: k + m[0].length } : null;
}

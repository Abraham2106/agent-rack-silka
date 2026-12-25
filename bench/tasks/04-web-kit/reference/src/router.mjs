export function createRouter() {
  const make = () => ({ fixed: new Map(), one: null, rest: null, end: new Map() }), root = make();
  function* walk(node, parts, i, got) {
    if (i === parts.length) { if (node.end.size) yield { end: node.end, got }; return; }
    if (node.fixed.has(parts[i])) yield* walk(node.fixed.get(parts[i]), parts, i + 1, got);
    if (node.one && parts[i] !== '') yield* walk(node.one, parts, i + 1, [...got, parts[i]]);
    if (node.rest) yield { end: node.rest.end, got: [...got, parts.slice(i).join('/')] };
  }
  return {
    add(method, pattern, handler) {
      if (typeof pattern !== 'string' || pattern[0] !== '/') throw Error('A pattern begins with /'); const parts = pattern.slice(1).split('/'), names = []; let node = root;
      parts.forEach((p, i) => {
        if (p[0] !== ':' && p[0] !== '*') { const key = p; if (!node.fixed.has(key)) node.fixed.set(key, make()); node = node.fixed.get(key); return; }
        const name = p.slice(1); if (!name || names.includes(name)) throw Error('Wrong name in ' + pattern); if (p[0] === '*' && i < parts.length - 1) throw Error('* goes at the end'); names.push(name); node = p[0] === ':' ? node.one ??= make() : node.rest ??= make();
      });
      if (node.end.has(method)) throw Error('Repeated: ' + method + ' ' + pattern); node.end.set(method, { handler, names });
    },
    find(method, path) {
      let parts; try { parts = path.slice(1).split('/').map(decodeURIComponent); } catch { return null; } if (path[0] !== '/') return null; const allowed = new Set();
      for (const { end, got } of walk(root, parts, 0, [])) { const f = end.get(method) ?? (method === 'HEAD' ? end.get('GET') : undefined); if (f) return { handler: f.handler, params: Object.fromEntries(f.names.map((n, i) => [n, got[i]])) }; for (const m of end.keys()) allowed.add(m); }
      if (!allowed.size) return null; if (allowed.has('GET')) allowed.add('HEAD'); return { allowed: [...allowed].sort() };
    },
  };
}

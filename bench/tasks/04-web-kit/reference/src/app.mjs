import http from 'node:http'; import { readBody } from './body.mjs'; import { formatCookie, parseCookies } from './cookies.mjs'; import { parseQuery } from './query.mjs'; import { createRouter } from './router.mjs';
export function createApp() {
  const router = createRouter(), chain = [];
  async function handle(request, response) {
    const i = request.url.indexOf('?'), path = i < 0 ? request.url : request.url.slice(0, i), set = []; let body;
    const c = { request, method: request.method, path, params: {}, query: parseQuery(i < 0 ? '' : request.url.slice(i + 1)), cookies: parseCookies(request.headers.cookie), body: () => body ??= readBody(request), status: 200, headers: {}, setCookie: (...a) => { set.push(formatCookie(...a)); } };
    let result; const found = router.find(c.method, path); if (found?.params) c.params = found.params;
    const last = () => { if (!found) { c.status = 404; return { error: 'Not found' }; } if (found.allowed) { c.status = 405; c.headers.Allow = found.allowed.join(', '); return { error: 'Method not allowed' }; } return found.handler(c); };
    try { const run = async k => { if (k === chain.length) return last(); let used = false; return chain[k](c, async () => { if (used) throw Error('next was called twice'); used = true; return run(k + 1); }); }; result = await run(0); }
    catch (e) { const own = e?.status >= 400 && e.status < 500; c.status = own ? e.status : 500; result = { error: own ? e.message : 'Internal error' }; for (const k of Object.keys(c.headers)) if (k.toLowerCase() === 'content-type') delete c.headers[k]; }
    let data = null, type; if (result === undefined || result === null) c.status = 204; else if (typeof result === 'string') { data = Buffer.from(result); type = 'text/plain; charset=utf-8'; } else if (Buffer.isBuffer(result)) { data = result; type = 'application/octet-stream'; } else { data = Buffer.from(JSON.stringify(result)); type = 'application/json; charset=utf-8'; }
    if (data) { response.setHeader('content-type', type); response.setHeader('content-length', data.length); } for (const [k, v] of Object.entries(c.headers)) response.setHeader(k, v); if (set.length) response.setHeader('set-cookie', set);
    if (closing) response.setHeader('connection', 'close'); response.writeHead(c.status); response.end(c.method === 'HEAD' || !data ? undefined : data);
  }
  let closing = false;
  return {
    use(m) { chain.push(m); }, route(method, pattern, handler) { router.add(method, pattern, handler); },
    async listen(port) {
      const sockets = new Map(), server = http.createServer((q, r) => { const s = q.socket; sockets.set(s, (sockets.get(s) ?? 0) + 1); r.on('close', () => { sockets.set(s, sockets.get(s) - 1); if (closing && !sockets.get(s)) s.end(); }); handle(q, r).catch(() => r.destroy()); });
      server.on('connection', s => { sockets.set(s, 0); s.on('close', () => sockets.delete(s)); }); await new Promise((a, b) => { server.once('error', b); server.listen(port, '127.0.0.1', a); });
      return { port: server.address().port, close: () => new Promise(a => { closing = true; server.close(() => a()); for (const [s, n] of sockets) if (!n) s.destroy(); }) };
    },
  };
}

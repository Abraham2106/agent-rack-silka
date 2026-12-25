import { randomUUID } from 'node:crypto';
export function createClient({ base, token, retries = 3, wait = ms => new Promise(r => { setTimeout(r, ms); }) }) {
  async function call(method, path, body, { headers = {}, once = false } = {}) {
    for (let i = 0; ; i++) {
      let r, data; try { r = await fetch(base + path, { method, headers: { ...body !== undefined && { 'content-type': 'application/json' }, ...token && { authorization: 'Bearer ' + token }, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }); const t = await r.text(); data = t ? JSON.parse(t) : undefined; } catch (e) { if (r) throw e; if (once || i >= retries) throw e; await wait(100 * 2 ** i); continue; }
      if (r.ok) return data; if (r.status === 503 && i < retries) { await wait(100 * 2 ** i); continue; } const { code, message, problems, missing } = data?.error ?? {}; throw Object.assign(Error(message ?? 'Status ' + r.status), { code, status: r.status, problems, missing });
    }
  }
  const id = encodeURIComponent;
  return {
    addProduct: d => call('POST', '/products', d, { once: true }), getProduct: s => call('GET', '/products/' + id(s)), updateProduct: (s, c, v) => call('PATCH', '/products/' + id(s), c, { headers: { 'if-match': `"${v}"` }, once: true }), reserve: o => call('POST', '/reservations', o, { headers: { 'idempotency-key': randomUUID() } }),
    confirm: r => call('POST', `/reservations/${id(r)}/confirm`), release: r => call('POST', `/reservations/${id(r)}/release`), getReservation: r => call('GET', '/reservations/' + id(r)), events: (since = 0) => call('GET', '/events?since=' + since),
    async *products({ text } = {}) { let after; do { const q = new URLSearchParams({ limit: '100', ...text !== undefined && { text }, ...after && { after } }), p = await call('GET', '/products?' + q); yield* p.items; after = p.next; } while (after); },
  };
}

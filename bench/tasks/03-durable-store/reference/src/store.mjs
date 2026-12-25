import fs from 'node:fs'; import path from 'node:path'; import { createHash, randomUUID } from 'node:crypto';
const taken = new Set(), sum = t => createHash('sha256').update(t).digest('hex').slice(0, 16), problem = (code, m) => Object.assign(Error(m), { code });
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function lock(dir) {
  const file = path.join(dir, 'lock'), key = fs.realpathSync(dir);
  if (taken.has(key)) throw problem('E_LOCKED', 'This store is open');
  for (; ;) {
    try { fs.writeFileSync(file, String(process.pid), { flag: 'wx' }); break; } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const pid = Number(fs.readFileSync(file, 'utf8')); if (pid && pid !== process.pid && alive(pid)) throw problem('E_LOCKED', 'This store is open in process ' + pid);
    const old = file + '.' + randomUUID(); try { fs.renameSync(file, old); fs.rmSync(old); } catch { /* another one was faster */ }
  }
  taken.add(key); return () => { taken.delete(key); fs.rmSync(file, { force: true }); };
}
const record = ops => { const body = JSON.stringify(ops); return sum(body) + ' ' + body + '\n'; };
const apply = (map, ops) => { for (const [k, v] of ops) if (v === undefined || v === null) map.delete(k); else map.set(k, v); };
const readers = (map, check = () => { }) => ({
  get(k) { check(); return map().get(k); }, has(k) { check(); return map().has(k); }, get size() { check(); return map().size; },
  keys({ prefix = '', after, limit = Infinity } = {}) { check(); return [...map().keys()].filter(k => k.startsWith(prefix) && (after === undefined || k > after)).sort((a, b) => a < b ? -1 : a > b ? 1 : 0).slice(0, limit); },
});
function load(file) {
  const map = new Map(); let data; try { data = fs.readFileSync(file); } catch (e) { if (e.code === 'ENOENT') return { map, good: 0 }; throw e; }
  let at = 0, good = 0, broken = false;
  while (at < data.length) {
    const end = data.indexOf(10, at), line = data.subarray(at, end < 0 ? data.length : end).toString('utf8'); let ops;
    if (end >= 0 && line[16] === ' ' && sum(line.slice(17)) === line.slice(0, 16)) ops = JSON.parse(line.slice(17));
    if (!ops) broken = true; else if (broken) throw problem('E_CORRUPT', 'There is damage before valid records'); else { apply(map, ops); good = end + 1; }
    at = end < 0 ? data.length : end + 1;
  }
  return { map, good };
}
export async function open(directory, { fsync = h => h.sync(), compactAt = 1e6 } = {}) {
  fs.mkdirSync(directory, { recursive: true }); const unlock = lock(directory), file = path.join(directory, 'data.log'); let kept, handle, size;
  try { for (const f of fs.readdirSync(directory)) if (f.endsWith('.tmp')) fs.rmSync(path.join(directory, f)); const r = load(file); kept = r.map; size = r.good; handle = await fs.promises.open(file, 'a+'); await fs.promises.truncate(file, size); } catch (e) { await handle?.close(); unlock(); throw e; }
  let now = new Map(kept), queue = [], work = null, closed = false, base = size;
  const check = () => { if (closed) throw Error('The store is closed'); };
  async function flush() {
    await null;
    while (queue.length) {
      const all = queue; queue = []; const writes = all.filter(q => q.ops);
      if (writes.length) try {
        const data = Buffer.from(writes.map(q => record(q.ops)).join('')); await handle.appendFile(data); await fsync(handle); size += data.length; for (const q of writes) { apply(kept, q.ops); q.resolve(); }
      } catch (e) { await fs.promises.truncate(file, size).catch(() => { }); now = new Map(kept); for (const q of queue) if (q.ops) apply(now, q.ops); for (const q of writes) q.reject(e); }
      const asked = all.filter(q => !q.ops);
      if (asked.length || (size > compactAt && size > 4 * base)) try { await rewrite(); for (const q of asked) q.resolve(); } catch (e) { base = size; for (const q of asked) q.reject(e); }
    }
    work = null;
  }
  async function rewrite() {
    const temp = file + '.tmp', data = Buffer.from([...kept].map(e => record([e])).join('')), h = await fs.promises.open(temp, 'w'); try { await h.writeFile(data); await fsync(h); } finally { await h.close(); }
    await handle.close(); try { await fs.promises.rename(temp, file); size = base = data.length; } finally { handle = await fs.promises.open(file, 'a+'); }
  }
  const add = ops => new Promise((resolve, reject) => { if (ops) apply(now, ops); queue.push({ ops, resolve, reject }); work ??= flush(); });
  const words = (...v) => { check(); if (!v.every(x => typeof x === 'string')) throw Error('Keys and values are texts'); };
  const store = readers(() => now, check);
  return Object.assign(Object.defineProperties({}, Object.getOwnPropertyDescriptors(store)), {
    async set(k, v) { words(k, v); return add([[k, v]]); }, async delete(k) { words(k); const had = now.has(k); await add([[k, null]]); return had; },
    async batch(list) { check(); const ops = list.map(o => { if (Object.hasOwn(o, 'delete')) { words(o.delete); return [o.delete, null]; } words(o.set, o.value); return [o.set, o.value]; }); return add(ops); },
    snapshot() { check(); const copy = new Map(now); return readers(() => copy); }, async compact() { check(); return add(null); },
    async close() { if (closed) return; closed = true; while (work) await work; await handle.close(); unlock(); },
  });
}

import { next, previous } from './next.mjs'; import { parseCron } from './parse.mjs';
export function createScheduler({ now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const jobs = new Map(), running = new Set(); let timer, stopped = false;
  function arm() { if (timer !== undefined) clearTimer(timer); timer = undefined; const at = Math.min(...[...jobs.values()].filter(j => j.next).map(j => j.next.getTime())); if (!stopped && Number.isFinite(at)) timer = setTimer(tick, Math.min(2147483647, Math.max(0, at - now()))); }
  function tick() { timer = undefined; const t = now(); for (const j of [...jobs.values()]) if (j.next && j.next.getTime() <= t) { const last = previous(j.parsed, new Date(t + 1)) ?? j.next, date = last < j.next ? j.next : last; j.next = next(j.parsed, new Date(t)); if (j.busy) j.skipped++; else run(j, date); } arm(); }
  function run(j, date) { j.runs++; j.busy = true; let p; const end = e => { j.busy = false; j.error = e ? String(e.e?.message ?? e.e) : null; }; try { p = j.job(date); } catch (e) { end({ e }); return; } if (typeof p?.then !== 'function') { end(); return; } const w = Promise.resolve(p).then(() => end(), e => end({ e })).then(() => { running.delete(w); }); running.add(w); }
  return {
    add(name, cron, job) { if (stopped) throw Error('The scheduler has stopped'); if (jobs.has(name)) throw Error('Repeated: ' + name); const parsed = parseCron(cron); jobs.set(name, { name, cron, parsed, job, next: next(parsed, new Date(now())), runs: 0, skipped: 0, error: null, busy: false }); arm(); },
    remove(name) { const had = jobs.delete(name); arm(); return had; },
    list: () => [...jobs.values()].sort((a, b) => a.name < b.name ? -1 : 1).map(j => ({ name: j.name, cron: j.cron, next: j.next?.toISOString() ?? null, runs: j.runs, skipped: j.skipped, error: j.error })),
    async stop() { stopped = true; arm(); while (running.size) await Promise.all(running); },
  };
}

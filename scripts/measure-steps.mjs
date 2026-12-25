// How long the hub needs for each step of an ensemble, without the agents: 20 rounds with a real Git repository,
// a real journal and only Rack simulated. node scripts/measure-steps.mjs [events that the journal already has] [rounds]
// Run it with nothing else on the machine. Starting a process and the first read of a new file dominate on Windows.
import { fixture, good } from '../test/worker-fixture.mjs';
import { reportWorkers, startWorkers } from '../src/silka/ensemble-workers.mjs';
import { wakeOnce } from '../src/silka/ensemble-supervisor.mjs';

const before = Number(process.argv[2] ?? 0), rounds = Number(process.argv[3] ?? 20);
const cleanups = [], quiet = () => {};
const f = fixture({ mock: { timers: { enable() {}, tick() {} } }, after: run => cleanups.push(run) }, {
  spec: { maxTurns: 10000, coordinator: { maxAttempts: 3, timeoutMs: 600000,
    workers: { acceptUnsandboxedAgentWorkspaceWriteRisk: true, maxActive: 3, maxTotal: 10000, check: { tests: ['accept.mjs'] } } } }, max: 10 });
const row = f.row, wakes = f.auth.runs.wakes, times = {};
try {
  for (let i = 0; i < before; i++) f.auth.runs.ensembleBoard(row, ['post', 'old-' + i, 'note', 'x'.repeat(200)], { tree: [{ id: row.id }], remaining: 1 });
  const lap = async (name, run) => { const at = performance.now(); await run(); (times[name] ??= []).push(performance.now() - at); };
  const wake = () => wakeOnce(f.ctx, f.auth, f.grant, quiet);
  // Everything old is read first, so each round has only its own messages.
  await wake();
  while (wakes.workers.view(row).active) { await f.settle({ note: 'read' }); await wake(); await wake(); await wake(); }
  for (let round = 0; round < rounds; round++) {
    f.post('work ' + round);
    await f.settle({ workers: [1, 2, 3].map(n => ({ task: `part ${n} of ${round}` })) });
    await lap('decide', async () => { await wake(); await wake(); });
    await lap('launch3', () => startWorkers(f.ctx, f.auth, f.grant, quiet));
    const running = f.running();
    if (running.length !== 3) throw Error(`round ${round}: ${running.length} workers instead of 3`);
    await lap('idlePass', () => f.pass());
    for (const [i, session] of running.entries()) {
      f.deliver(session, good);
      if (i) await reportWorkers(f.ctx, f.auth, f.grant, quiet); else await lap('collect', () => reportWorkers(f.ctx, f.auth, f.grant, quiet));
    }
    await lap('prepareNextTurn', wake);
    while (wakes.workers.view(row).active) { await f.settle({ note: 'seen' }); await wake(); await wake(); await wake(); }
  }
  const show = list => { const s = list.toSorted((a, b) => a - b), at = q => Math.round(s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)] * 10) / 10; return { median: at(0.5), p95: at(0.95), max: at(1) }; };
  console.log(JSON.stringify({ eventsBefore: before, rounds, milliseconds: Object.fromEntries(Object.entries(times).map(([k, v]) => [k, show(v)])) }, null, 1));
} finally { for (const run of cleanups) run(); }

// Tape-to-tip test of the TAREAS CICLE with agent-rack REAL (not a false hub): start
// agent-rack in a separate port with the effective config of the hub, creates a disposable repo, spears
// tasks with the TaskManager and runs the hub task supervisor against that agent-rack.
// agents are real (by default OpenCode with a free model) and work on worktrees of the
// Silka folder. Check the tab that comes out of each scenario.
//   node scripts/e2e-task-cycle.mjs [--port 18997] [--agent opencode] [--model opencode/hy4-flash-free]
//                                   [--scenarios delivery,empty,crashed,slow,codex,cursor,conflict-a,conflict-b]
//                                   [--verify-s 25] [--max-sessions N] [--cursor-model auto] [--conflict-agent codex] [--no-merge]
// Escenarios:
//   deliver the agent create a → file pass, with evidence session + diff + verify.
//   vacio    el agente no cambia nada (maxRepairs 0) → Fail tab per diff and the check does not run (BUG-09).
//   the session ends in error (non-existing model) → tab per session, without checking (BUG-09).
//   codex / cursor: as delivery, with the real agent Codex or Cursor (model of your config).
//   Phase 2 (except --sin-mezcla): pass chips are approved as human and the mixing supervisor
//   real mix them to main; it is checked main, the check out of the repo and the hub does not freeze.
//   Chop-a / chop-b: two tasks create chop-txt; the second chop when mixing, gets the notice,
//            does git rebase main and is mixed after reapproval (--agente-choque, default codex).
//   lento    verify de 25 s (--verify-s N for another length; with 150 passes the 2 min guard: the supervisor does not freeze while running (BUG-11).
// Do not touch the actual search record or Silka repo tasks: use SILKA_CONFIG_DIR temporary
// y vigila solo el repo desechable.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const arg = (name, def, legacy = name) => {
  const i = process.argv.findIndex((value) => value === `--${name}` || value === `--${legacy}`);
  return i > 0 ? process.argv[i + 1] : def;
};
const scenarioAliases = new Map([
  ['delivery', 'entrega'], ['empty', 'vacio'], ['crashed', 'caida'], ['slow', 'lento'],
  ['conflict-a', 'choque-a'], ['conflict-b', 'choque-b'],
]);
const port = Number(arg('port', 18997));
const agent = arg('agent', 'opencode');
const model = arg('model', 'opencode/hy4-flash-free');
const scenarios = String(arg('scenarios', 'delivery,empty,crashed,slow,codex,cursor,conflict-a,conflict-b', 'escenarios'))
  .split(',').map((name) => name.trim()).filter(Boolean).map((name) => scenarioAliases.get(name) ?? name);
const slowSeconds = Number(arg('verify-s', 25));
// --max-sesiones N lowers the agent-rack cap (security.maxConcurrentSessions) to force BUG-10.
const maxSessions = Number(arg('max-sessions', 0, 'max-sesiones'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Temporary config BEFORE importing Silka: the test tasks do not dirty the actual config.
const tmpConfig = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-e2e-cycle-config-'));
process.env.SILKA_CONFIG_DIR = tmpConfig;

const { DashboardRemoteClient } = await import('agent-rack/dist/cli/dashboard/remoteClient.js');
const { tokenFilePath } = await import('agent-rack/dist/security/auth.js');
const { loadSilkaConfig, writeEffectiveAgentRackConfig } = await import('../src/silka/hub.mjs');
const { signalProcessTree } = await import('../src/silka/proc.mjs');
const { gitRun } = await import('../src/silka/tasks/git.mjs');
const { createTaskManager } = await import('../src/silka/tasks/manager.mjs');
const { startTaskSupervisor } = await import('../src/silka/tasks/supervisor.mjs');
const { STATES } = await import('../src/silka/tasks/states.mjs');
const { prepareWorktreeRemoval } = await import('../src/silka/tasks/worktree-cleanup.mjs');
const { removeTaskWorktree } = await import('../src/silka/tasks/worktree.mjs');
const { worktreesBase } = await import('../src/silka/paths.mjs');
const { createReviewService } = await import('../src/silka/review/service.mjs');
const { startMergeSupervisor } = await import('../src/silka/merge/supervisor.mjs');

const { root, config } = loadSilkaConfig();
const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-e2e-cycle-repo-'));
gitRun(repo, ['init', '-b', 'main']);
gitRun(repo, ['config', 'user.email', 'e2e@example.com']);
gitRun(repo, ['config', 'user.name', 'e2e']);
fs.writeFileSync(path.join(repo, 'README.md'), 'the disposable repo of the e2e test of Silka\n');
gitRun(repo, ['add', 'README.md']);
gitRun(repo, ['commit', '-m', 'base']);

const stamp = Date.now().toString(36);
const VERIFY_OK = 'node -e "process.exit(0)"';
const SPECS = {
  entrega: {
    id: `e2e-entrega-${stamp}`,
    title: 'Crear hola.txt',
    scope: 'hola.txt',
    deliver: 'hola.txt con el texto hola',
    prompt: 'Crea en este directorio un archivo llamado hola.txt cuyo contenido sea exactamente: hola\nNo hagas nada más. No hagas commits.',
    verify: 'node -e "process.exit(require(\'fs\').readFileSync(\'hola.txt\',\'utf8\').includes(\'hola\')?0:1)"',
    maxRepairs: 0,
  },
  vacio: {
    id: `e2e-vacio-${stamp}`,
    title: 'No cambiar nada',
    scope: 'nada',
    deliver: 'nada',
    prompt: 'No crees ni modifiques ningún archivo. Responde solo: ok',
    verify: 'node -e "require(\'fs\').writeFileSync(\'verify-corrio.txt\',\'1\')"',
    maxRepairs: 0,
  },
  caida: {
    id: `e2e-caida-${stamp}`,
    title: 'Failing session',
    scope: 'caida.txt',
    deliver: 'caida.txt',
    prompt: 'Crea caida.txt con el texto caida.',
    verify: VERIFY_OK,
    maxRepairs: 0,
    model: 'opencode/modelo-que-no-existe',
  },
  lento: {
    id: `e2e-lento-${stamp}`,
    title: 'Crear lento.txt',
    scope: 'lento.txt',
    deliver: 'lento.txt con el texto lento',
    prompt: 'Crea en este directorio un archivo llamado lento.txt cuyo contenido sea exactamente: lento\nNo hagas nada más. No hagas commits.',
    // Each check command has a top of 120 s: a longer check is broken into sections of ≤ 90 s.
    verify: Array.from({ length: Math.ceil(slowSeconds / 90) }, (_, i) => {
      const ms = Math.round((slowSeconds * 1000) / Math.ceil(slowSeconds / 90));
      return `node -e "setTimeout(()=>process.exit(0),${ms})" tramo-${i + 1}`;
    }),
    maxRepairs: 0,
  },
  // Same as the other real agents (each with the model of their config).
  codex: {
    id: `e2e-codex-${stamp}`,
    title: 'Crear codex.txt',
    scope: 'codex.txt',
    deliver: 'codex.txt con el texto codex',
    prompt: 'Crea en este directorio un archivo llamado codex.txt cuyo contenido sea exactamente: codex\nNo hagas nada más. No hagas commits.',
    verify: 'node -e "process.exit(require(\'fs\').readFileSync(\'codex.txt\',\'utf8\').includes(\'codex\')?0:1)"',
    maxRepairs: 0,
    agent: 'codex',
    model: config.agents?.codex?.model,
  },
  cursor: {
    id: `e2e-cursor-${stamp}`,
    title: 'Crear cursor.txt',
    scope: 'cursor.txt',
    deliver: 'cursor.txt con el texto cursor',
    prompt: 'Crea en este directorio un archivo llamado cursor.txt cuyo contenido sea exactamente: cursor\nNo hagas nada más. No hagas commits.',
    verify: 'node -e "process.exit(require(\'fs\').readFileSync(\'cursor.txt\',\'utf8\').includes(\'cursor\')?0:1)"',
    maxRepairs: 0,
    agent: 'cursor',
    // "car": with the default model the Cursor account responds "You're out of usage. Switch to Auto."
    model: arg('cursor-model', config.agents?.cursor?.model || 'auto', 'modelo-cursor'),
  },
  // Clash: two tasks create the same file with different content. The second in mixed click
  // with main; Silka sends the notice to the agent, who must make git rebase main and solve; returns to
  // review, again approved and mixed.
  'choque-a': {
    id: `e2e-choque-a-${stamp}`,
    title: 'Crear choque.txt (a)',
    scope: 'choque.txt',
    deliver: 'choque.txt con el texto a',
    prompt: 'Crea en este directorio un archivo llamado choque.txt cuyo contenido sea exactamente: a\nNo hagas nada más. No hagas commits.',
    verify: 'node -e "process.exit(require(\'fs\').existsSync(\'choque.txt\')?0:1)"',
    maxRepairs: 1,
  },
  'choque-b': {
    id: `e2e-choque-b-${stamp}`,
    title: 'Crear choque.txt (b)',
    scope: 'choque.txt',
    deliver: 'choque.txt con las líneas a y b',
    prompt: 'Crea en este directorio un archivo llamado choque.txt cuyo contenido sea exactamente: b\nNo hagas nada más. No hagas commits.',
    verify: 'node -e "process.exit(require(\'fs\').existsSync(\'choque.txt\')?0:1)"',
    maxRepairs: 1,
    agent: arg('conflict-agent', 'codex', 'agente-choque'),
    model: config.agents?.[arg('conflict-agent', 'codex', 'agente-choque')]?.model,
  },
};
/** Scenarios whose tab must be passed and which phase 2 approves and blends to main. */
const DELIVERS = new Set(['entrega', 'lento', 'codex', 'cursor', 'choque-a', 'choque-b']);
const FILE_OF = { entrega: 'hola.txt', lento: 'lento.txt', codex: 'codex.txt', cursor: 'cursor.txt', 'choque-a': 'choque.txt', 'choque-b': 'choque.txt' };

let server;
let stopSupervisor = async () => {};
const failures = [];
const check = (cond, msg) => { console.log(`${cond ? '  ok ' : '  MAL'} ${msg}`); if (!cond) failures.push(msg); };
let mgr;
try {
  const security = maxSessions > 0 ? { ...(config.security || {}), maxConcurrentSessions: maxSessions } : config.security;
  const cfgFile = writeEffectiveAgentRackConfig({ ...config, port, ...(security ? { security } : {}) }, port);
  const bin = path.join(root, 'node_modules', 'agent-rack', 'bin', 'agent-rack.js');
  server = spawn(process.execPath, [bin, 'start', '-t', 'sse', '-c', cfgFile], { cwd: root, stdio: ['pipe', 'ignore', 'ignore'] });
  let runtime = null;
  for (let i = 0; i < 80 && !runtime; i += 1) {
    await sleep(250);
    try {
      const r = JSON.parse(fs.readFileSync(tokenFilePath(port), 'utf8'));
      if (r.pid === server.pid) runtime = r;
    } catch { /* Not yet. */ }
  }
  if (!runtime) throw new Error('agent-rack test did not start');
  console.log(`agent-rack real en el puerto ${port} (pid ${server.pid}); repo desechable ${repo}`);

  mgr = createTaskManager(repo, { preferManual: false, maxConcurrentTasks: 4 });
  const specs = scenarios.map((s) => {
    if (!SPECS[s]) throw new Error(`escenario desconocido: ${s}`);
    const spec = { agent, model, ...SPECS[s] };
    if (!spec.model) delete spec.model;
    return spec;
  });
  await mgr.launch(specs, { manual: false, cause: 'e2e' });

  // If the process freezes, it is measured: with spawnSync inside the supervisor (BUG-11), the timer
  // deja de disparar mientras corre el verify.
  let maxLag = 0;
  let last = Date.now();
  const lagTimer = setInterval(() => { const now = Date.now(); maxLag = Math.max(maxLag, now - last - 200); last = now; }, 200);
  const logs = [];
  stopSupervisor = startTaskSupervisor({
    readRuntime: () => runtime,
    connect: async (rt) => { const c = new DashboardRemoteClient(`http://127.0.0.1:${port}/sse`, rt.token); await c.connect(); return c; },
    repoRoots: [repo],
    log: (m) => { logs.push(m); console.log(`  [hub] ${m}`); },
  });

  const terminal = new Set([STATES.READY_FOR_REVIEW, STATES.VERIFICATION_FAILED, STATES.BLOCKED, STATES.DISCARDED]);
  const deadline = Date.now() + 6 * 60_000 + slowSeconds * 1000;
  let lagDuringVerify = 0;
  while (Date.now() < deadline) {
    await sleep(1000);
    const rows = mgr.list().filter((t) => specs.some((s) => s.id === t.id));
    if (rows.every((t) => terminal.has(t.state))) break;
  }
  clearInterval(lagTimer);
  // Maximum process time throughout the cycle: with spawnSync (BUG-11) the loop of this test
  // It is also blocked, so it is no use to measure "while checking"; everything is measured.
  lagDuringVerify = maxLag;
  await stopSupervisor();
  stopSupervisor = async () => {};

  if (maxSessions > 0) {
    const limitLines = logs.filter((m) => /has reached its session limit|Maximum concurrent sessions/.test(m));
    console.log(`
${maxSessions} session stop: ${limitLines.length} top notice (s) on log`);
    check(limitLines.length === 1, 'tope: se avisa una sola vez');
    check(limitLines.every((m) => /has reached its session limit/.test(m)), 'cap: no repeated lines of "did not start"');
  }
  for (const s of scenarios) {
    const t = mgr.list().find((x) => x.id === SPECS[s].id);
    const kinds = (t.card?.evidence || []).map((e) => `${e.kind}:${e.ok ? 'ok' : 'falla'}`).join(' ');
    console.log(`\n${s}: estado ${t.state}, meeting ${t.sessionOutcome || '-'}, ficha ${t.card?.gates || '-'} [${kinds}]`);
    if (t.startError) console.log(`  startError: ${t.startError}`);
    console.log(`  files: ${(t.card?.filesAll || []).join(', ') || '(ninguno)'}`);
    if (DELIVERS.has(s)) {
      check(t.state === STATES.READY_FOR_REVIEW, `${s}: list _ for _ revision`);
      check(t.card?.gates === 'pass', `${s}: ficha pass`);
      check(t.card?.evidence?.some((e) => e.kind === 'session' && e.ok), `${s}: evidencia session ok`);
      check(t.card?.evidence?.some((e) => e.kind === 'diff' && e.ok), `${s}: evidencia diff ok`);
      check(t.card?.evidence?.some((e) => e.kind === 'verify' && e.ok), `${s}: verify ran and passed`);
    }
    if (s === 'caida') {
      check(t.sessionOutcome && t.sessionOutcome !== 'completed', `fall: the session did not end well (${t.sessionOutcome})`);
      check(t.state === STATES.VERIFICATION_FAILED, 'caida: verificacion_fallida');
      check(t.card?.gates === 'fail', 'caida: ficha fail');
      check(t.card?.evidence?.some((e) => e.kind === 'session' && !e.ok), 'caida: evidencia session falla');
      check(!t.card?.evidence?.some((e) => e.kind === 'verify'), 'fall: the check did not run');
    }
    if (s === 'vacio') {
      check(t.state === STATES.VERIFICATION_FAILED, 'vacio: verificacion_fallida');
      check(t.card?.gates === 'fail', 'vacio: ficha fail');
      check(t.card?.evidence?.some((e) => e.kind === 'diff' && !e.ok), 'emptiness: diff evidence fails');
      check(!t.card?.evidence?.some((e) => e.kind === 'verify'), 'empty: the check did not run');
    }
    if (s === 'lento') {
      check(lagDuringVerify < 2000, `slow: the process does not freeze during the check (maximum pause ${lagDuringVerify} ms)`);
      check(!logs.some((m) => /cycle hung/.test(m)), 'slow: the watchman does not hang him');
    }
  }

  // Phase 2: approve (as human, as the tray) and let the hub mixing supervisor
  // He runs next to the task supervisor, like in the hub.
  const toMerge = scenarios.filter((s) => DELIVERS.has(s) && mgr.list().find((x) => x.id === SPECS[s].id)?.state === STATES.READY_FOR_REVIEW);
  if (toMerge.length && !process.argv.some((value) => value === '--no-merge' || value === '--sin-mezcla')) {
    console.log(`\nfase 2: aprobar y mezclar ${toMerge.join(', ')}`);
    const review = createReviewService(repo, { actor: 'human' });
    for (const s of toMerge) {
      const t = mgr.list().find((x) => x.id === SPECS[s].id);
      try {
        review.approve(t.id, { version: t.version });
      } catch (err) {
        check(false, `${s}: se aprueba (${err.message})`);
      }
    }
    maxLag = 0;
    last = Date.now();
    const lag2 = setInterval(() => { const now = Date.now(); maxLag = Math.max(maxLag, now - last - 200); last = now; }, 200);
    const connect = async (rt) => { const c = new DashboardRemoteClient(`http://127.0.0.1:${port}/sse`, rt.token); await c.connect(); return c; };
    const hubLogFn = (m) => { logs.push(m); console.log(`  [hub] ${m}`); };
    stopSupervisor = startTaskSupervisor({ readRuntime: () => runtime, connect, repoRoots: [repo], log: hubLogFn });
    const stopMerge = startMergeSupervisor({ readRuntime: () => runtime, connect, repoRoots: [repo], log: hubLogFn });
    const ids = toMerge.map((s) => SPECS[s].id);
    const settled = new Set([STATES.MERGED, STATES.VERIFICATION_FAILED, STATES.DISCARDED, STATES.BLOCKED]);
    const deadline2 = Date.now() + 5 * 60_000 + slowSeconds * 2000;
    let lastStates = '';
    const reapproved = new Set();
    const mergeFailures = new Map();
    while (Date.now() < deadline2) {
      await sleep(1000);
      const rows = mgr.list().filter((t) => ids.includes(t.id));
      for (const t of rows) {
        if (t.mergeFailure && !mergeFailures.has(t.id)) mergeFailures.set(t.id, t.mergeFailure);
        // After repairing a shock, it is rechecked: it is approved again (once), as the human would do.
        if (t.state === STATES.READY_FOR_REVIEW && !reapproved.has(t.id)) {
          reapproved.add(t.id);
          console.log(`  ${t.id}: recheck after repair (${t.card?.gates} tab); again approved`);
          try { review.approve(t.id, { version: t.version }); } catch (err) { console.log(`  could not be approved: ${err.message}`); }
        }
      }
      const now = rows.map((t) => `${t.id.replace(/-[a-z0-9]+$/, '')}:${t.state}`).join(' ');
      if (now !== lastStates) { console.log(`  estados: ${now}`); lastStates = now; }
      if (rows.every((t) => settled.has(t.state))) break;
    }
    clearInterval(lag2);
    await stopMerge();
    await stopSupervisor();
    stopSupervisor = async () => {};
    const mainFiles = gitRun(repo, ['ls-tree', '-r', '--name-only', 'main'], { repoRoot: repo }).stdout.split(/\r?\n/).filter(Boolean);
    const log = gitRun(repo, ['log', '--format=%s', 'main'], { repoRoot: repo }).stdout.trim().split(/\r?\n/);
    console.log(`  main: ${mainFiles.join(', ')}`);
    console.log(`  commits: ${log.join(' | ')}`);
    for (const s of toMerge) {
      const t = mgr.list().find((x) => x.id === SPECS[s].id);
      if (t.mergeFailure) console.log(`  ${s} mergeFailure: ${JSON.stringify(t.mergeFailure).slice(0, 400)}`);
      check(t.state === STATES.MERGED, `${s}: mezclada (estado ${t.state})`);
      check(mainFiles.includes(FILE_OF[s]), `${s}: ${FILE_OF[s]} is in main`);
      check(!t.worktreePath, `${s}: your worktree was cleaned`);
    }
    check(!mainFiles.some((f) => f.startsWith('.silka/')), 'mezcla: nada de .silka/ en main');
    if (toMerge.includes('choque-b') && toMerge.includes('choque-a')) {
      const b = mgr.list().find((x) => x.id === SPECS['choque-b'].id);
      const failure = mergeFailures.get(b.id);
      console.log(`  choque-b: falla de mezcla vista ${JSON.stringify(failure || null).slice(0, 200)}; reparaciones ${b.repairCount || 0}`);
      check(failure?.kind === 'conflict', 'shock: the second task hits main (conflict)');
      check((b.repairCount || 0) >= 1, 'shock: the agent was sent the repair notice');
      const content = fs.existsSync(path.join(repo, 'choque.txt')) ? fs.readFileSync(path.join(repo, 'choque.txt'), 'utf8') : '';
      console.log(`  choque.txt en main: ${JSON.stringify(content)}`);
    }
    const status = gitRun(repo, ['status', '--porcelain'], { repoRoot: repo }).stdout.trim();
    check(toMerge.every((s) => fs.existsSync(path.join(repo, FILE_OF[s]))), 'mixture: the rep checkout was updated with main');
    console.log(`  status del repo: ${status || '(limpio)'}`);
    check(maxLag < 2000, `mixture: the process does not freeze (maximum pause ${maxLag} ms)`);
  }
} catch (err) {
  failures.push(err instanceof Error ? err.message : String(err));
  console.error(`FALLÓ: ${err instanceof Error ? err.message : String(err)}`);
} finally {
  await stopSupervisor().catch(() => {});
  if (server) signalProcessTree(server.pid, { force: true });
  try { fs.rmSync(tokenFilePath(port), { force: true }); } catch { /* It's gone. */ }
  for (const t of mgr?.list() || []) {
    if (!t.worktreePath) continue;
    prepareWorktreeRemoval(repo, t.worktreePath);
    removeTaskWorktree(repo, t.id, t.worktreePath);
  }
  gitRun(repo, ['worktree', 'prune'], { repoRoot: repo });
  try { fs.rmdirSync(worktreesBase(repo)); } catch { /* was not empty or no longer */ }
  try { fs.rmSync(repo, { recursive: true, force: true }); } catch { /* queda en %TEMP% */ }
  try { fs.rmSync(tmpConfig, { recursive: true, force: true }); } catch { /* queda en %TEMP% */ }
}
console.log(failures.length ? `\nRESULTADO: FALLA (${failures.length})` : '\nRESULTADO: OK');
process.exit(failures.length ? 1 : 0);

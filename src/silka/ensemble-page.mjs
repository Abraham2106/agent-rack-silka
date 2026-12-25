// The ensemble as a person sees it: a tree in the terminal, or one page that never changes and asks for the data.
// Both are read from the journal and the transcripts. Neither can change anything.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { loadSilkaConfig } from './hub-config.mjs';
import { silkaConfigDir } from './paths.mjs';
import { createPersistentRuns } from './persistent-runs.mjs';
import { redactSecrets } from './redact.mjs';
import { readStore } from './state.mjs';
import { readConversation } from './transcript.mjs';

/**
 * @typedef {import('./runs/ensemble-map.mjs').EnsembleMap & import('./runs/ensemble-parts.mjs').EnsembleParts} Ensemble
 * @typedef {{ at:number, kind:string, text:string }} Step
 */

const PAGE = path.join(import.meta.dirname, 'page');
/** @type {Record<string, [file:string, type:string]>} */
const FILES = { '/': ['index.html', 'text/html'], '/page.css': ['page.css', 'text/css'], '/icons.css': ['icons.css', 'text/css'],
  ...Object.fromEntries(['page.js', 'dom.js', 'icons.js', 'words.js'].map(name => ['/' + name, [name, 'text/javascript']])) };
const HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'" };
const STEPS = 60;
const CODE = 400000;

/** Neither secrets nor the name of the personal folder. @param {unknown} value */
const clean = value => [os.homedir(), os.homedir().replaceAll('\\', '/'), os.homedir().replaceAll('\\', '\\\\')].reduce((text, home) => text.replaceAll(home, '~'), redactSecrets(String(value ?? '')));
/** @param {string} text @param {number} length */
const cut = (text, length) => text.length > length ? text.slice(0, length - 1).trimEnd() + '…' : text;
/** @param {import('./runs/ensemble-map.mjs').EnsembleMap[]} maps */
export function ensembleText(maps) {
  return maps.map(map => [`${map.name}  ${map.id.slice(0, 8)}  ${map.checks.passed} passed, ${map.checks.other} not, ${map.checks.pending} to check`,
    `coordinator  ${map.coordinator.state}  ${map.coordinator.turns} turns`,
    ...map.agents.map((a, i) => `${i === map.agents.length - 1 ? '└─' : '├─'} ${a.label}  ${a.state.padEnd(10)} ${cut(redactSecrets(a.title) || 'started by the operator', 90)}`),
    ...map.tasks.filter(t => !t.agent && t.state !== 'refused').map(t => ` ·  ${t.state}  ${cut(redactSecrets(t.title), 90)}`)].join('\n')).join('\n\n') || 'No ensemble is registered here.';
}

/** What the hub noted about the workers of a project. @param {string} projectId @returns {{ sessionId?:string, worktreePath?:string, agent?:string }[]} */
function ledger(projectId) {
  const file = path.join(silkaConfigDir(), 'delegation', 'shared', projectId + '.json');
  return fs.existsSync(file) ? Object.values(JSON.parse(fs.readFileSync(file, 'utf8')).entries) : [];
}

/**
 * What a worker did, turn by turn. Its worktree is only its own, so every turn noted there belongs to it.
 * @param {string} projectId @param {string} sessionId
 */
export function workerActivity(projectId, sessionId) {
  const cwd = ledger(projectId).find(entry => entry.sessionId === sessionId)?.worktreePath;
  return readConversation(sessionId, { tasks: cwd ? readStore(cwd).tasks.map(turn => ({ ...turn, sessionId })) : [] });
}

/** The journal of this computer. Looking must not create it. */
export function openJournal() {
  const directory = path.join(silkaConfigDir(), 'persistent-runs');
  /** @type {ReturnType<typeof createPersistentRuns>|undefined} */
  let runs;
  return () => runs ??= fs.existsSync(directory) ? createPersistentRuns({ directory, authorize: () => {}, actor: 'viewer' }) : undefined;
}

/** Reads every ensemble of this computer on each call. */
export function ensembleReader() {
  const journal = openJournal();
  return () => journal()?.ensembleMaps() ?? [];
}

/** @param {import('./runs/ensemble-stats.mjs').EnsembleStats[]} rows */
export const statsText = rows => rows.map(s => `${s.name}  ${s.accepted} commits passed, ${s.failedChecks} checks failed after a delivery (${s.deliveries} delivered)  ${s.turns} turns${s.turnsPerAccepted === null ? '' : ', ' + s.turnsPerAccepted + ' for each commit that passed'}  a person: called ${s.toldPerson}, wrote ${s.fromPerson}`).join('\n') || 'No ensemble is registered here.';

/** What a command does, for who does not read commands. The first that fits. @type {[RegExp, string][]} */
const KINDS = [[/^edit\b/i, 'edit'], [/^(?:write|create|add)\b/i, 'create'], [/^node --check/i, 'syntax'], [/^(?:node --test|npm (?:run )?test|npx )/i, 'test'], [/^node\b/i, 'code'], [/^npm/i, 'script'],
  [/^git (?:status|diff|log|ls)/i, 'changes'], [/^git show/i, 'before'], [/^git (?:merge|cherry|check|switch|restore)/i, 'bring'], [/^git (?:add|commit)/i, 'commit'], [/^git\b/i, 'git'],
  [/^(?:get-content|gc|cat|type|sed)\b/i, 'read'], [/^(?:rg|get-childitem|gci|ls|dir|select-string|find)\b/i, 'search'], [/^(?:new-item|mkdir)\b/i, 'folder'], [/^silka\b/i, 'silka'], [/^(?:stop-process|taskkill)\b/i, 'stop']];

/** `→ $ "C:\\…\\powershell.exe" -Command 'git merge…'` says no more than `git merge…`. @param {import('./transcript.mjs').TranscriptEvent} event @returns {Step} */
function stepOf(event) {
  const text = clean(event.tool?.target || event.tool?.detail || event.text).replace(/^→?\s*\$?\s*/, '')
    .replace(/^"[^"]*(?:powershell|pwsh|bash|cmd)(?:\.exe)?"\s+(?:-NoProfile\s+)?(?:-Command|-lc|-c|\/c)\s+/i, '').replace(/^['"]/, '').replace(/\s+/g, ' ');
  return { at: Date.parse(event.at ?? ''), kind: KINDS.find(([shape]) => shape.test(text))?.[1] ?? 'other', text: cut(text, 220) };
}

/** The turns of each worker. One that has ended is not read again. */
function turnReader() {
  /** @type {Map<string, { start:number, steps:Step[] }[]>} */
  const ended = new Map();
  return /** @param {string} project @param {string} session @param {boolean} done */ (project, session, done) => {
    const known = ended.get(session);
    if (known && done) return known;
    ended.delete(session);
    const events = workerActivity(project, session);
    const turns = [...new Set(events.map(e => e.turnId))].map(id => {
      const own = events.filter(e => e.turnId === id);
      return { start: Date.parse((own.find(e => e.kind === 'user') ?? own[0])?.at ?? ''), steps: own.filter(e => e.kind === 'tool').slice(-STEPS).map(stepOf) };
    });
    if (done) ended.set(session, turns);
    return turns;
  };
}

/** The name and the model of an agent of the hub. @param {string|undefined} key */
function agentOf(key) {
  try {
    const agent = key ? loadSilkaConfig().config.agents?.[key] : undefined;
    return { name: clean(agent?.name ?? key), model: clean(agent?.model) };
  } catch { return { name: clean(key), model: '' }; }
}

/** All that the page draws of one ensemble. Times are milliseconds. @param {Ensemble} map @param {ReturnType<typeof turnReader>} turnsOf */
function runOf(map, turnsOf) {
  const parts = map.parts.map(part => ({ ...part, after: part.after.map(clean), key: clean(part.key), attempts: part.attempts.map(a => {
    const turn = a.sessionId ? turnsOf(map.projectSessionId, a.sessionId, map.agents.every(w => w.sessionId !== a.sessionId || w.state !== 'running'))[a.turn - 1] : undefined;
    return { ...a, sessionId: undefined, task: clean(a.task), said: a.said && clean(a.said), reason: a.reason && clean(a.reason), files: a.files.map(clean), startedAt: a.sessionId ? a.startedAt ?? turn?.start ?? a.askedAt : null,
      failures: a.failures.map(f => ({ file: clean(f.file), test: clean(f.test), error: clean(f.error) })), steps: turn?.steps ?? [] };
  }) }));
  const attempts = parts.flatMap(p => p.attempts);
  /** Without a reader, what an agent writes is for everybody. @param {import('./runs/ensemble-map.mjs').MapMessage} m */
  const reader = m => m.kind === 'worker-finished' ? 'coordinator' : m.to === 'workers' || (m.to === 'coordinator' && !['human', 'verifier'].includes(m.from)) ? 'all'
    : parts.filter(p => p.attempts.some(a => a.agent === m.to)).at(-1)?.key ?? m.to;
  const feed = [...map.messages, ...map.notes].sort((a, b) => a.at.localeCompare(b.at)).map(m => {
    const told = Object.hasOwn(map.about, m.id) ? map.about[m.id] : undefined;
    const attempt = m.kind === 'verdict' || m.kind === 'worker-finished' ? attempts.find(a => a.id === told?.attempt) : undefined;
    const text = m.kind === 'worker-finished' ? attempt?.said || m.text : m.kind === 'verdict' ? (attempt?.failures ?? []).map(f => `${f.test || f.file}: ${f.error}`).join('\n') : m.kind === 'verification-request' ? '' : m.text;
    return { id: m.id, at: Date.parse(m.at), from: m.from, to: reader(m), kind: m.kind, part: told ? clean(told.part) : null, outcome: attempt?.outcome ?? null,
      commit: attempt?.commit?.slice(0, 8) ?? (m.kind === 'verification-request' ? m.text : null), text: clean(text).replace(/\b([a-f0-9]{8})[a-f0-9]{32}\b/g, '$1') };
  });
  return { id: map.id, name: clean(map.name), startedAt: Date.parse(map.createdAt), endedAt: map.restedAt, commit: map.commit, chief: agentOf(map.coordinator.agent), writer: agentOf(ledger(map.projectSessionId).at(-1)?.agent),
    coordinator: { state: clean(map.coordinator.state), turns: map.coordinator.turns, decisions: map.decidedAt }, parts, feed };
}

/**
 * The page and its data on this computer. It answers only GET, and only to a page of its own address.
 * @param {{ maps?:()=>Ensemble[], port?:number }} [opts]
 */
export function ensembleServer({ maps = ensembleReader(), port = 0 } = {}) {
  const turnsOf = turnReader();
  const pick = /** @param {string|null} id */ id => { const all = maps(); return { all, map: all.find(m => m.id === id) ?? all[0] }; };
  const server = http.createServer((request, response) => {
    /** @param {number} status @param {string} type @param {string|Buffer} body */
    const send = (status, type, body) => { response.writeHead(status, { ...HEADERS, 'content-type': type + '; charset=utf-8' }); response.end(body); };
    // Another page of the browser could reach this port under a name of its own.
    if (!/^(?:127\.0\.0\.1|localhost):\d+$/.test(request.headers.host ?? '')) { send(403, 'text/plain', 'Only from this computer.'); return; }
    if (request.method !== 'GET') { send(405, 'text/plain', 'This page only reads.'); return; }
    try {
      const url = new URL(request.url ?? '/', 'http://localhost');
      if (url.pathname === '/state') {
        const { all, map } = pick(url.searchParams.get('id'));
        const data = JSON.stringify({ ensembles: all.map(m => ({ id: m.id, name: clean(m.name) })), run: map ? runOf(map, turnsOf) : null });
        const tag = createHash('sha256').update(data).digest('hex').slice(0, 16);
        const same = url.searchParams.get('tag') === tag;
        send(200, 'application/json', `{"tag":"${tag}","now":${Date.now()},${same ? '"same":true' : `"data":${data}`}}`);
        return;
      }
      if (url.pathname === '/code') {
        const commit = url.searchParams.get('commit') ?? '';
        const { map } = pick(url.searchParams.get('id'));
        const root = map && JSON.parse(fs.readFileSync(path.join(silkaConfigDir(), 'delegation', 'shared', 'projects.json'), 'utf8')).projects.find((/** @type {{ id:string }} */ p) => p.id === map.projectSessionId)?.root;
        // Only the code that this ensemble delivered.
        if (!root || !map.parts.some(p => p.attempts.some(a => a.commit === commit))) { send(404, 'text/plain', 'Not found.'); return; }
        execFile('git', ['-C', root, 'show', '--format=', '--no-color', '--no-ext-diff', '--no-textconv', '--first-parent', '-m', commit], { maxBuffer: 10 * CODE, windowsHide: true },
          (error, stdout) => { if (error) send(404, 'text/plain', 'Not found.'); else send(200, 'text/plain', clean(stdout).slice(0, CODE)); });
        return;
      }
      const file = Object.hasOwn(FILES, url.pathname) ? FILES[url.pathname] : undefined;
      if (file) send(200, file[1], fs.readFileSync(path.join(PAGE, file[0])));
      else send(404, 'text/plain', 'Not found.');
    } catch (error) {
      // The hub may be writing just now. The page asks again.
      send(503, 'application/json', JSON.stringify({ error: clean(error instanceof Error ? error.message : error) }));
    }
  });
  return {
    /** @returns {Promise<string>} its address */
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => { const at = server.address(); resolve(`http://127.0.0.1:${typeof at === 'object' ? at?.port : port}/`); });
    }),
    /** @returns {Promise<void>} */
    close: () => new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

const USAGE = 'Usage: silka ensembles [--json]  |  silka ensembles stats [--json]  |  silka ensembles serve [--port <n>]';

/** @param {string[]} argv @param {{ print?:(text:string)=>void, signal?:AbortSignal }} [deps] */
export async function ensemblesCli(argv, { print = console.log, signal } = {}) {
  if (argv[0] === 'stats') {
    if (argv.length > 2 || (argv[1] !== undefined && argv[1] !== '--json')) throw Error(USAGE);
    const rows = openJournal()()?.ensembleStats() ?? [];
    print(argv[1] ? JSON.stringify(rows) : statsText(rows));
    return;
  }
  if (argv[0] !== 'serve') {
    if (argv.length > 1 || (argv.length && argv[0] !== '--json')) throw Error(USAGE);
    const maps = ensembleReader()();
    print(argv.length ? JSON.stringify(maps) : ensembleText(maps));
    return;
  }
  const port = argv.length === 1 ? 0 : argv.length === 3 && argv[1] === '--port' ? Number(argv[2]) : NaN;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error(USAGE);
  const server = ensembleServer({ port });
  print(`${await server.listen()} shows the ensembles of ${silkaConfigDir()}. Ctrl+C ends it.`);
  const { stopSignal } = await import('./rack-view.mjs');
  await stopSignal(signal);
  await server.close();
}

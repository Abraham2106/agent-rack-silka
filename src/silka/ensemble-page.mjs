// The ensemble as a person sees it: who talks to whom, the tasks, the messages and the notes.
// One page without scripts or outside files, drawn from the journal. It cannot change anything.
import fs from 'node:fs';
import path from 'node:path';
import { silkaConfigDir } from './paths.mjs';
import { createPersistentRuns } from './persistent-runs.mjs';
import { createRackDashboardServer } from './rack-dashboard.mjs';
import { redactSecrets } from './redact.mjs';
import { tone } from './runs/ensemble-map.mjs';
import { readStore } from './state.mjs';
import { escapeHtml } from './trace.mjs';
import { readConversation } from './transcript.mjs';

/**
 * @typedef {import('./runs/ensemble-map.mjs').EnsembleMap} EnsembleMap
 * @typedef {{ key:string, label:string, title:string, state:string, detail:string, x:number, y:number }} Node
 */

const SHOWN = 40;
const WIDTH = 1040;
const BOX = { width: 230, height: 86, gap: 24, columns: 4 };
const TOP = 268;

/** @param {unknown} value */
const esc = value => escapeHtml(redactSecrets(String(value ?? '')));
/** @param {string} text @param {number} length */
const cut = (text, length) => text.length > length ? text.slice(0, length - 1).trimEnd() + '…' : text;
/** @param {string} at the clock of this computer */
const clock = at => { const d = new Date(at); return [d.getHours(), d.getMinutes()].map(n => String(n).padStart(2, '0')).join(':'); };

/** Agents first. Tasks that nobody has started are drawn too, as empty places. @param {EnsembleMap} map @returns {Node[]} */
function nodes(map) {
  const places = [...map.agents.map(a => ({ key: a.label, label: a.label, title: a.title || 'started by the operator', state: a.state, detail: a.checks ? 'checks ' + a.checks : a.turn > 1 ? `turn ${a.turn}` : '' })),
    ...map.tasks.filter(t => !t.agent && t.state !== 'refused').map(t => ({ key: t.id, label: '', title: t.title, state: t.state, detail: '' }))].slice(0, SHOWN);
  return places.map((place, i) => {
    const row = Math.floor(i / BOX.columns);
    const inRow = Math.min(BOX.columns, places.length - row * BOX.columns);
    const left = (WIDTH - inRow * BOX.width - (inRow - 1) * BOX.gap) / 2;
    return { ...place, x: left + (i % BOX.columns) * (BOX.width + BOX.gap), y: TOP + row * (BOX.height + 52) };
  });
}

/** @param {EnsembleMap} map */
function graph(map) {
  const list = nodes(map);
  const height = (list.at(-1)?.y ?? TOP - 60) + BOX.height + 34;
  const middle = WIDTH / 2;
  const bus = TOP - 24;
  /** @param {number} x @param {number} y @param {number} width @param {number} h @param {string} kind @param {string} title @param {string} detail */
  const plain = (x, y, width, h, kind, title, detail) => `<g class="node ${kind}"><rect x="${x}" y="${y}" width="${width}" height="${h}" rx="10"/>`
    + `<text class="name" x="${x + width / 2}" y="${y + 27}">${esc(title)}</text><text class="more" x="${x + width / 2}" y="${y + 47}">${esc(detail)}</text></g>`;
  // Lines go around the boxes: the first row hangs from the bar, the others from the gap on their left.
  const lines = list.map(({ x, y }) => y === TOP ? `M${x + BOX.width / 2} ${bus}V${y - 3}` : `M${x - BOX.gap / 2} ${bus}V${y + BOX.height / 2}H${x - 3}`);
  // A dashed line goes from work to who builds on it or checks it.
  const place = /** @param {import('./runs/ensemble-map.mjs').MapTask|undefined} t */ t => list.find(n => n.key === (t?.agent ?? t?.id));
  const waits = [...map.tasks.flatMap(t => t.after.map(name => ({ from: place(map.tasks.filter(other => other.name === name).at(-1)), to: place(t) }))),
    ...map.agents.filter(a => a.checks).map(a => ({ from: list.find(n => n.key === a.checks), to: list.find(n => n.key === a.label) }))]
    .flatMap(({ from, to }) => from && to && from !== to ? [`M${from.x + BOX.width / 2 + 20} ${from.y + BOX.height}`
      + (from.y < to.y ? `C${from.x + BOX.width / 2 + 20} ${to.y - 10} ${to.x + BOX.width / 2 - 20} ${from.y + BOX.height + 10} ${to.x + BOX.width / 2 - 20} ${to.y - 3}`
        : `C${from.x + BOX.width / 2 + 20} ${from.y + BOX.height + 34} ${to.x + BOX.width / 2 - 20} ${to.y + BOX.height + 34} ${to.x + BOX.width / 2 - 20} ${to.y + BOX.height + 3}`)] : []);
  const ends = list.map(({ x, y }) => y === TOP ? x + BOX.width / 2 : x - BOX.gap / 2);
  const { passed, other, pending } = map.checks;
  // A failure that was corrected is history. One that still stands is not.
  const failing = map.agents.some(a => a.state === 'failed' || a.state === 'withdrawn');
  return `<svg viewBox="0 0 ${WIDTH} ${height}" role="img" aria-label="${esc(`${map.name}: a coordinator and ${map.agents.length} workers`)}">
<defs><marker id="tip" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" orient="auto"><path class="tip" d="M0 0 8 4 0 8z"/></marker></defs>
<path class="line" marker-end="url(#tip)" d="M${middle} 74V113"/>
<path class="line" marker-end="url(#tip)" d="M${middle + 130} 148H${middle + 247}"/>
${list.length ? `<path class="line" d="M${middle} 180V${bus}M${Math.min(middle, ...ends)} ${bus}H${Math.max(middle, ...ends)}"/>` : ''}
${lines.map(d => `<path class="line" marker-end="url(#tip)" d="${d}"/>`).join('')}
${[...new Set(waits)].map(d => `<path class="line waits" marker-end="url(#tip)" d="${d}"/>`).join('')}
${plain(middle - 130, 14, 260, 60, 'person', 'Human', 'goals and approval')}
${plain(middle - 130, 116, 260, 64, tone(map.coordinator.state), 'Coordinator', `${cut(map.coordinator.state, 24)} · ${map.coordinator.turns} turn${map.coordinator.turns === 1 ? '' : 's'}`)}
${plain(middle + 250, 116, 230, 64, failing ? 'bad' : pending ? 'pending' : passed ? 'good' : 'quiet', 'Verifier', `${passed} passed · ${other} not · ${pending} to check`)}
${list.map(n => `<g class="node ${tone(n.state)}${n.label ? '' : ' empty'}"><title>${esc(n.title)}</title><rect x="${n.x}" y="${n.y}" width="${BOX.width}" height="${BOX.height}" rx="10"/>`
  + `<text class="name" x="${n.x + BOX.width / 2}" y="${n.y + 26}">${esc(n.label ? 'Agent ' + n.label : 'Not started')}</text>`
  + `<text class="more" x="${n.x + BOX.width / 2}" y="${n.y + 47}">${esc(cut(n.title, 32))}</text>`
  + `<text class="state" x="${n.x + BOX.width / 2}" y="${n.y + 69}">${esc([n.state, n.detail].filter(Boolean).join(' · '))}</text></g>`).join('\n')}
</svg>`;
}

/** @template T @param {string} title @param {string} about @param {T[]} items newest first @param {(item:T)=>string} draw */
function board(title, about, items, draw) {
  return `<section class="board"><h3>${title}</h3><p>${about}</p>${items.length ? `<ol>${items.slice(0, SHOWN).map(item => `<li>${draw(item)}</li>`).join('\n')}</ol>` : '<p class="none">Nothing yet.</p>'}
${items.length > SHOWN ? `<p class="none">${items.length - SHOWN} older ones are not shown.</p>` : ''}</section>`;
}

/** @param {EnsembleMap} map */
function ensembleHtml(map) {
  /** @param {string} state */
  const chip = state => `<span class="chip ${tone(state)}">${esc(state)}</span>`;
  /** @param {import('./runs/ensemble-map.mjs').MapMessage} m */
  const message = m => `<div class="head"><b>${esc(m.from)} → ${esc(m.to)}</b><span>${esc(m.kind.replaceAll('-', ' '))}</span><time datetime="${esc(m.at)}">${clock(m.at)}</time></div><div class="text">${esc(cut(m.text, 600))}</div>`;
  return `<article><h2>${esc(map.name)}</h2><p class="request">${esc(cut(map.request, 300))}</p>
<div class="graph">${graph(map)}</div>
<div class="boards">
${board('Task board', 'What the coordinator asked for.', [...map.tasks].reverse(), t => `<div class="head"><b>${esc(t.agent ? 'Agent ' + t.agent : 'Nobody yet')}</b>${chip(t.state)}</div><div class="text">${esc(t.title)}</div>${t.after.length || t.commit ? `<div class="head"><span>${esc([t.after.length && 'after ' + t.after.join(', '), t.commit && 'commit ' + t.commit.slice(0, 8)].filter(Boolean).join(' · '))}</span></div>` : ''}`)}
${board('Message board', 'What each one told another. A delivery is the word of the worker until it is checked.', [...map.messages].reverse(), message)}
${board('Notes board', 'Context and decisions that stay.', [...map.notes].reverse(), message)}
</div></article>`;
}

const CSS = `:root{color-scheme:light dark;--page:#f4f3ee;--card:#fcfdf9;--ink:#1f2a24;--soft:#55695f;--edge:#c5d0c8;--line:#2a6b5d;--moving:#dcebf7;--moving-ink:#1d4f7a;--good:#dcefdf;--good-ink:#1f5f36;--bad:#f8dfd6;--bad-ink:#8f3216;--pending:#f7ecc9;--pending-ink:#6d5208;--quiet:#eceee9;--quiet-ink:#4d5a53}
@media(prefers-color-scheme:dark){:root{--page:#161c19;--card:#1e2622;--ink:#e6ece7;--soft:#a3b3aa;--edge:#3b4942;--line:#6db3a2;--moving:#1d3a52;--moving-ink:#b5d9f5;--good:#1f4029;--good-ink:#b5e3c0;--bad:#54291b;--bad-ink:#f7c4b2;--pending:#483b14;--pending-ink:#f1dc9b;--quiet:#2a332e;--quiet-ink:#b7c4bc}}
*{box-sizing:border-box}body{margin:0;background:var(--page);color:var(--ink);font:15px/1.5 system-ui,sans-serif}main{max-width:1120px;margin:0 auto;padding:28px 20px 48px}
h1{font-size:24px;margin:0}h2{font-size:19px;margin:0 0 4px}h3{font-size:16px;margin:0}.digest,.request,.board p{color:var(--soft);margin:2px 0 14px}
article{margin-top:28px}.graph{overflow-x:auto;background:var(--card);border:1px solid var(--edge);border-radius:12px;padding:12px}.graph svg{display:block;width:100%;min-width:720px}
.line{fill:none;stroke:var(--line);stroke-width:2}.waits{stroke-dasharray:5 4;opacity:.75}.tip{fill:var(--line)}.node rect{stroke:var(--edge);stroke-width:1.5}.node text{text-anchor:middle;font:13px system-ui,sans-serif}.node .name{font-size:16px;font-weight:650}
.empty rect{stroke-dasharray:6 5}${['moving', 'good', 'bad', 'pending', 'quiet'].map(t => `.${t} rect{fill:var(--${t})}.${t} text{fill:var(--${t}-ink)}.chip.${t}{background:var(--${t});color:var(--${t}-ink)}`).join('')}
.person rect{fill:var(--card)}.person text{fill:var(--ink)}.boards{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:16px;margin-top:16px}
.board{background:var(--card);border:1px solid var(--edge);border-radius:12px;padding:16px;min-width:0}.board ol{list-style:none;margin:0;padding:0;max-height:520px;overflow:auto}.board li{border-top:1px solid var(--edge);padding:9px 0}
.head{display:flex;flex-wrap:wrap;gap:4px 10px;align-items:baseline}.head span:not(.chip),.head time{color:var(--soft);font-size:13px}.head time{margin-left:auto}.chip{border-radius:20px;padding:0 9px;font-size:13px}.text{overflow-wrap:anywhere;white-space:pre-wrap}`;

/** The same maps always give the same page. @param {EnsembleMap[]} maps @param {{ refreshMs?:number }} [opts] */
export function ensemblePage(maps, { refreshMs } = {}) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
${refreshMs === undefined ? '' : `<meta http-equiv="refresh" content="${Math.max(1, Math.round(refreshMs / 1000))}">`}<title>Silka ensembles</title><style>${CSS}</style></head>
<body><main><h1>Ensembles</h1><p class="digest">Read from the journal. This page cannot change anything.</p>
${maps.map(ensembleHtml).join('\n') || '<p>No ensemble is registered here.</p>'}
</main></body></html>
`;
}

/** @param {EnsembleMap[]} maps */
export function ensembleText(maps) {
  return maps.map(map => [`${map.name}  ${map.id.slice(0, 8)}  ${map.checks.passed} passed, ${map.checks.other} not, ${map.checks.pending} to check`,
    `coordinator  ${map.coordinator.state}  ${map.coordinator.turns} turns`,
    ...map.agents.map((a, i) => `${i === map.agents.length - 1 ? '└─' : '├─'} ${a.label}  ${a.state.padEnd(10)} ${cut(redactSecrets(a.title) || 'started by the operator', 90)}`),
    ...map.tasks.filter(t => !t.agent && t.state !== 'refused').map(t => ` ·  ${t.state}  ${cut(redactSecrets(t.title), 90)}`)].join('\n')).join('\n\n') || 'No ensemble is registered here.';
}

/**
 * What a worker did, turn by turn. Its worktree is only its own, so every turn noted there belongs to it.
 * @param {string} projectId @param {string} sessionId
 */
export function workerActivity(projectId, sessionId) {
  const file = path.join(silkaConfigDir(), 'delegation', 'shared', projectId + '.json');
  /** @type {{ sessionId?:string, worktreePath?:string }[]} */
  const entries = fs.existsSync(file) ? Object.values(JSON.parse(fs.readFileSync(file, 'utf8')).entries) : [];
  const cwd = entries.find(entry => entry.sessionId === sessionId)?.worktreePath;
  return readConversation(sessionId, { tasks: cwd ? readStore(cwd).tasks.map(turn => ({ ...turn, sessionId })) : [] });
}

/** Reads every ensemble of this computer on each call. Looking must not create a store. */
export function ensembleReader() {
  const directory = path.join(silkaConfigDir(), 'persistent-runs');
  /** @type {ReturnType<typeof createPersistentRuns>|undefined} */
  let runs;
  return () => {
    if (!runs && fs.existsSync(directory)) runs = createPersistentRuns({ directory, authorize: () => {}, actor: 'viewer' });
    return runs?.ensembleMaps() ?? [];
  };
}

const USAGE = 'Usage: silka ensembles [--json | --html <file>]  |  silka ensembles serve [--port <n>] [--interval <ms>]';

/** @param {string[]} argv @param {{ print?:(text:string)=>void, signal?:AbortSignal }} [deps] */
export async function ensemblesCli(argv, { print = console.log, signal } = {}) {
  const serve = argv[0] === 'serve';
  const args = serve ? argv.slice(1) : [...argv];
  const options = new Map();
  while (args.length) {
    const key = args.shift() ?? '';
    const value = key === '--json' ? '' : args.shift();
    if (!(serve ? ['--port', '--interval'] : ['--json', '--html']).includes(key) || options.has(key) || value === undefined || value.startsWith('--')) throw Error(USAGE);
    options.set(key, value);
  }
  if (options.size > 1 && !serve) throw Error(USAGE);
  const maps = ensembleReader();
  if (!serve) {
    const file = options.get('--html');
    if (file) { fs.writeFileSync(file, ensemblePage(maps()), { mode: 0o600 }); print('Written to ' + file); }
    else print(options.has('--json') ? JSON.stringify(maps()) : ensembleText(maps()));
    return;
  }
  const [port, refreshMs] = [Number(options.get('--port') ?? 0), Number(options.get('--interval') ?? 5000)];
  const server = createRackDashboardServer({ snapshot: maps, render: ensemblePage, port, refreshMs });
  await server.listen();
  print(`${server.url} shows the ensembles of ${silkaConfigDir()}. Ctrl+C ends it.`);
  const { stopSignal } = await import('./rack-view.mjs');
  await stopSignal(signal);
  await server.close();
}

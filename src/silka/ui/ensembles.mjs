// The ensembles inside `silka ui`: the same map as the web page, turned into lines. No key here changes anything.
import { clip } from '../format.mjs';
import { redactSecrets } from '../redact.mjs';
import { escapeAgentText } from '../review/escape.mjs';
import { tone } from '../runs/ensemble-map.mjs';
import { wrapText } from './chat.mjs';
import { keyHints, segLine } from './paint.mjs';
import { inboxWindow } from './review.mjs';
import { palette } from './theme.mjs';

/**
 * `pick` is the chosen worker, task or message. Without one it is the first, so a board follows what is new.
 *
 * @typedef {import('../runs/ensemble-map.mjs').EnsembleMap} EnsembleMap
 * @typedef {import('../runs/ensemble-map.mjs').MapAgent} MapAgent
 * @typedef {import('./paint.mjs').Seg} Seg
 * @typedef {'workers'|'tasks'|'messages'|'notes'} Board
 * @typedef {{ id:string|null, board:Board, pick:string|null, open:boolean, scroll:number }} EnsembleView
 * @typedef {{ maps:EnsembleMap[]|null, activity:import('../transcript.mjs').TranscriptEvent[], error:string }} EnsembleData
 * @typedef {{ lines:Seg[][], scroll:number, page:number }} EnsembleScreen
 * @typedef {Partial<import('ink').Key>} Key
 */

/** @type {EnsembleView} */
export const FIRST_VIEW = { id: null, board: 'workers', pick: null, open: false, scroll: 0 };
/** @type {Record<string, Board>} */
const BOARDS = { w: 'workers', t: 'tasks', m: 'messages', n: 'notes' };
/** @type {Record<string, string>} */
const COLORS = { moving: palette.run, good: palette.ok, bad: palette.bad, pending: palette.prompt, quiet: palette.muted };
const LISTED = 4;
const FIELD = 11;
const STATE = 12;
const FAR = 1e6;

/** One line without secrets or anything that a terminal obeys. @param {unknown} text */
const plain = text => redactSecrets(escapeAgentText(text)).replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_C}]+/gu, ' ');
/** @param {unknown} text @param {number} width */
const cut = (text, width) => clip(plain(text), width);
/** @param {string|undefined} at the clock of this computer */
const clock = at => new Date(at ?? '').toTimeString().slice(0, 5);
/** @param {string|null} commit */
const short = commit => commit ? 'commit ' + plain(commit).slice(0, 8) : 'no commit';
/** @param {string} state */
const color = state => COLORS[tone(state)];
/** @param {boolean} on */
const mark = on => on ? '▸ ' : '  ';

/** @param {EnsembleMap[]} maps @param {EnsembleView} view */
const chosen = (maps, view) => maps.find(map => map.id === view.id) ?? maps[0];
/** What the arrows go through, in the order of the screen. @param {EnsembleMap} map @param {Board} board */
const keysOf = (map, board) => board === 'workers' ? map.agents.map(a => a.sessionId) : map[board].map(item => item.id).reverse();

/** @param {EnsembleMap} map @param {string} name a task, with the worker that has it now */
function named(map, name) {
  const worker = map.tasks.filter(t => t.name === name).at(-1)?.agent;
  return worker ? `${name} (${worker})` : name;
}
/** @param {EnsembleMap} map @param {{after:string[], waits:string[]}[]} tasks */
function links(map, tasks) {
  const waits = tasks.flatMap(t => t.waits);
  const after = tasks.flatMap(t => t.after).filter(name => !waits.includes(name));
  /** @param {string} verb @param {string[]} names */
  const say = (verb, names) => names.length ? [verb + ' ' + [...new Set(names)].map(name => named(map, name)).join(', ')] : [];
  return [...say('waits for', waits), ...say('builds on', after)];
}

/** Who is there, under the person who asked. @param {EnsembleMap} map @param {number} at @param {number} width */
function team(map, at, width) {
  const { passed, other, pending } = map.checks;
  // A failure that was corrected is history. One that still stands is not.
  const failing = map.agents.some(a => a.state === 'failed' || a.state === 'withdrawn');
  const rows = [
    ...map.agents.map((a, i) => ({ on: i === at, label: a.label, state: a.state, title: a.title || 'started by the operator',
      more: [a.turn > 1 && 'turn ' + a.turn, a.checks && 'checks ' + a.checks, ...links(map, map.tasks.filter(t => t.agent === a.label))] })),
    ...map.tasks.filter(t => !t.agent && t.state !== 'refused').map(t => ({ on: false, label: '·', state: t.state, title: t.title, more: links(map, [t]) })),
  ];
  /** @type {Seg[][]} */
  const lines = [
    [{ text: '  human', bold: true }, { text: '  ' + cut(map.request, width - 9), color: palette.muted }],
    [{ text: '  └─ ', color: palette.rule }, { text: 'coordinator', bold: true },
      { text: '  ' + cut(`${map.coordinator.state} · ${map.coordinator.turns} turn${map.coordinator.turns === 1 ? '' : 's'}`, width - 18), color: color(map.coordinator.state) }],
    [{ text: `     ${rows.length ? '├' : '└'}─ `, color: palette.rule }, { text: 'verifier', bold: true },
      { text: '  ' + clip(`${passed} passed, ${other} not, ${pending} to check`, width - 18), color: COLORS[failing ? 'bad' : pending ? 'pending' : passed ? 'good' : 'quiet'] }],
  ];
  let first = 0;
  rows.forEach(({ on, label, state, title, more }, i) => {
    const last = i === rows.length - 1;
    if (on) first = lines.length;
    lines.push([{ text: `${mark(on)}   ${last ? '└' : '├'}─ `, color: on ? palette.ink : palette.rule }, { text: plain(label).padEnd(3), bold: true },
      { text: cut(state, STATE - 1).padEnd(STATE), color: color(state) }, { text: cut(title, width - 11 - STATE), color: on ? palette.ink : palette.steelDim, bold: on }]);
    // On lines of its own, so that a long title never hides who waits for whom.
    const said = more.filter(Boolean).join(' · ');
    if (said) for (const line of wrapText(plain(said), width - 11)) lines.push([{ text: `     ${last ? ' ' : '│'}     `, color: palette.rule }, { text: line, color: palette.muted }]);
  });
  return { lines, first };
}

/** Two lines for each item. @param {EnsembleMap} map @param {Exclude<Board,'workers'>} board @param {number} at @param {number} room @param {number} width */
function boardLines(map, board, at, room, width) {
  /** @type {(on:boolean, head:Seg[], text:string) => Seg[][]} */
  const item = (on, head, text) => [[{ text: mark(on), color: palette.ink }, ...head], [{ text: '    ' + text, color: on ? palette.ink : palette.steelDim }]];
  const items = board === 'tasks'
    ? map.tasks.map(t => (/** @type {boolean} */ on) => item(on, [{ text: cut(t.state, STATE - 1).padEnd(STATE), color: color(t.state) },
      { text: cut([t.agent ? 'worker ' + t.agent : 'nobody yet', t.commit && short(t.commit), ...links(map, [t])].filter(Boolean).join(' · '), width - 2 - STATE), color: palette.muted }], cut(t.title, width - 4)))
    : map[board].map(m => (/** @type {boolean} */ on) => {
      const who = cut(`${m.from} → ${m.to}`, width - 11);
      return item(on, [{ text: clock(m.at) + '  ', color: palette.muted }, { text: who, bold: true },
        { text: '  ' + cut(m.kind.replaceAll('-', ' '), width - 11 - who.length), color: palette.muted }], cut(m.text, width - 4));
    });
  const { start, rows } = inboxWindow(items.reverse(), at, Math.floor(room / 2));
  return { lines: rows.flatMap((draw, i) => draw(start + i === at)), page: rows.length };
}

/** What stands behind the state of one worker. @param {EnsembleMap} map @param {MapAgent} agent @param {EnsembleData['activity']} activity @param {number} width */
function evidence(map, agent, activity, width) {
  const { delivery, verdict } = agent;
  /** @param {string} label @param {string} text @param {string} [ink] @returns {Seg[][]} */
  const field = (label, text, ink = palette.ink) => wrapText(plain(text), width - FIELD)
    .map((line, i) => [{ text: (i ? '' : label).padEnd(FIELD), color: palette.muted }, { text: line, color: ink }]);
  const tasks = map.tasks.filter(t => t.agent === agent.label);
  const recent = activity.filter(event => event.kind !== 'status').slice(-5);
  return [
    ...(tasks.length ? tasks.flatMap((t, i) => field(i ? 'then' : 'task', t.title)) : field('task', agent.title || 'started by the operator')),
    ...field('state', `${agent.state} · turn ${agent.turn}`, color(agent.state)),
    ...links(map, tasks).flatMap(text => field('', text)),
    ...(agent.checks ? field('checks', `${agent.checks}. The answer is an opinion, not a verdict.`) : []),
    ...(delivery ? [
      ...field('delivery', [`turn ${delivery.turn}`, delivery.status, delivery.reason, !agent.checks && short(delivery.commit)].filter(Boolean).join(' · ')),
      ...(delivery.kept ? field('kept', short(delivery.kept) + ', work that was left without committing. Nobody checked it.') : []),
      ...(delivery.files.length ? field('files', `${delivery.fileCount}: ${delivery.files.join(', ')}${delivery.fileCount > delivery.files.length ? ', …' : ''}`) : []),
    ] : field('delivery', 'none recorded')),
    ...(verdict ? field('verdict', `${verdict.outcome} · turn ${verdict.turn} · ${short(verdict.commit)}${delivery && delivery.turn > verdict.turn ? ' · before the last delivery' : ''}`, color(verdict.outcome))
      : agent.checks ? [] : field('verdict', 'none')),
    ...(verdict?.why ? field('why', verdict.why) : []),
    ...(delivery?.said ? [...field('it says', `“${delivery.said}”`, palette.prompt), ...field('', 'These are its own words, not a check.', palette.muted)] : []),
    ...(recent.length ? recent.flatMap(({ at, kind, tool, author, text }, i) => [[{ text: (i ? '' : 'activity').padEnd(FIELD), color: palette.muted },
      { text: cut(`${clock(at)} ${kind === 'tool' ? '→ ' + (tool?.target || text || tool?.name) : `${author ?? kind}: ${text}`}`, width - FIELD), color: palette.steelDim }]])
      : field('activity', 'no transcript of this session', palette.muted)),
  ];
}

/**
 * Everything inside the frame. `scroll` and `page` are what fits, for the next key.
 * @param {EnsembleData} data @param {EnsembleView} view @param {{width:number, height:number}} size @returns {EnsembleScreen}
 */
export function ensembleScreen({ maps, activity, error }, view, { width, height }) {
  const map = chosen(maps ?? [], view);
  /** @type {Seg[][]} */
  const problem = error ? [[{ text: cut('Not updated: ' + error, width), color: palette.bad }]] : [];
  if (!maps || !map) {
    const text = maps ? 'No ensemble is registered here.' : error ? '' : 'Reading the journal…';
    return { lines: [[{ text: 'Ensembles', bold: true }], ...problem, [{ text, color: palette.muted }]], scroll: 0, page: 1 };
  }
  const agent = view.open ? map.agents.find(a => a.sessionId === view.pick) : undefined;
  if (agent) {
    const all = evidence(map, agent, activity, width);
    const room = Math.max(1, height - 1 - problem.length);
    const scroll = Math.min(view.scroll, Math.max(0, all.length - room));
    const where = all.length > room ? `  ${scroll + 1}-${scroll + room}/${all.length}` : '';
    return { lines: [[{ text: cut(`Worker ${agent.label} of ${map.name}`, width - where.length), bold: true }, { text: where, color: palette.muted }],
      ...problem, ...all.slice(scroll, scroll + room)], scroll, page: room };
  }

  const list = inboxWindow(maps, maps.indexOf(map), Math.min(LISTED, Math.floor(height / 4)));
  const keys = keysOf(map, view.board);
  const at = Math.max(0, keys.indexOf(view.pick ?? ''));
  const room = Math.max(1, height - 2 - problem.length - list.rows.length);
  const nameWidth = Math.min(40, width - 28);
  /** @type {Seg[][]} */
  const top = [[{ text: 'Ensembles', bold: true }, { text: maps.length > 1 ? `  ${list.at + 1}/${maps.length}` : '', color: palette.muted }], ...problem,
    ...list.rows.map(m => /** @type {Seg[]} */ ([{ text: (m === map ? '● ' : '  ') + cut(m.name, nameWidth).padEnd(nameWidth), color: m === map ? palette.ink : palette.steelDim, bold: m === map },
      { text: `  ${plain(m.id).slice(0, 8)}  `, color: palette.muted }, { text: cut(m.coordinator.state.split(':')[0], 14), color: color(m.coordinator.state) }])),
    Object.values(BOARDS).flatMap(board => {
      const count = keysOf(map, board).length;
      return board === view.board ? [{ text: `[${board} ${count > 1 ? `${at + 1}/` : ''}${count}]  `, bold: true, color: palette.prompt }] : [{ text: `${board} ${count}  `, color: palette.muted }];
    })];
  if (view.board === 'workers') {
    const { lines, first } = team(map, at, width);
    return { lines: [...top, ...inboxWindow(lines, first, room).rows], scroll: 0, page: Math.max(1, Math.floor(room / 2)) };
  }
  const { lines, page } = boardLines(map, view.board, at, room, width);
  return { lines: [...top, ...(lines.length ? lines.slice(0, room) : [[{ text: '  Nothing yet.', color: palette.muted }]])], scroll: 0, page: Math.max(1, page) };
}

/** Ctrl+E, because a letter alone would no longer start a message. @param {string} input @param {Key} key */
export const isEnsemblesKey = (input, key) => Boolean(key.ctrl) && ['e', 'E', '\u0005'].includes(input);

/**
 * What a key does here: another view, or null to leave. Nothing else can come out of it.
 * @param {EnsembleMap[]} maps @param {EnsembleView} view @param {string} input @param {Key} key @param {number} page @returns {EnsembleView|null}
 */
export function ensembleKey(maps, view, input, key, page) {
  if (isEnsemblesKey(input, key)) return null;
  const back = key.escape || input === 'q';
  const step = key.upArrow ? -1 : key.downArrow ? 1 : key.pageUp ? -page : key.pageDown ? page : key.home ? -FAR : key.end ? FAR : 0;
  if (view.open) return back || key.return ? { ...view, open: false, scroll: 0 } : { ...view, scroll: Math.max(0, view.scroll + step) };
  if (back) return null;
  const map = chosen(maps, view);
  if (!map) return view;
  if (key.tab) {
    const next = maps[(maps.indexOf(map) + (key.shift ? maps.length - 1 : 1)) % maps.length];
    return { ...view, id: next?.id ?? null, pick: null };
  }
  const board = key.ctrl || key.meta ? undefined : BOARDS[input];
  if (board) return { ...view, board, pick: null };
  const keys = keysOf(map, view.board);
  const at = Math.max(0, keys.indexOf(view.pick ?? ''));
  if (key.return) return view.board === 'workers' && keys[at] ? { ...view, id: map.id, pick: keys[at], open: true, scroll: 0 } : view;
  const next = Math.min(keys.length - 1, Math.max(0, at + step));
  return step ? { ...view, pick: next > 0 ? keys[next] ?? null : null } : view;
}

/** @param {boolean} open @param {number} width */
export const ensembleFooterKeys = (open, width) => keyHints(open ? [['↑↓', 'scroll'], ['esc', 'back']]
  : [['↑↓', 'select'], ['enter', 'evidence'], ['w', 'workers'], ['t', 'tasks'], ['m', 'messages'], ['n', 'notes'], ['tab', 'next ensemble']], width);

/** @param {boolean} open @param {number} width */
export const ensembleHint = (open, width) => clip(open ? 'Worker evidence · read only · esc goes back' : 'Read only · tab next ensemble · esc goes back', width);

/**
 * @param {import('./paint.mjs').InkH} h @param {import('./paint.mjs').InkComponent} Box
 * @param {import('./paint.mjs').InkComponent} Text @param {{ height:number, lines:Seg[][] }} opts @returns {unknown}
 */
export function renderEnsembles(h, Box, Text, { height, lines }) {
  return h(Box, { flexGrow: 1, height, borderStyle: 'single', borderColor: 'gray', paddingX: 1, flexDirection: 'column', overflow: 'hidden' },
    ...lines.map((segs, i) => segLine(h, Text, segs, `ens-${i}`)));
}

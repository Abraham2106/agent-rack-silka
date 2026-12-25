// Draws an ensemble as it was at one moment: now, or any other while it is replayed.
// What agents wrote goes in as text, never as HTML.
import { h, s } from './dom.js';
import { bot, glyph, parcel, person, sheet, shield, stop } from './icons.js';
import { words } from './words.js';

const $ = id => document.getElementById(id);
const EVERY = 1500;
const SPEEDS = [30, 60, 120];

/** What this browser remembers of the page. */
const store = { get: key => { try { return localStorage.getItem('silka-' + key); } catch { return null; } }, set: (key, value) => { try { localStorage.setItem('silka-' + key, value); } catch { /* it keeps nothing for this page */ } } };
const T = words(store.get('language') ?? navigator.language);
const NOTES = new Set(['note', 'decision', 'question', 'rule']);

let run, tag = '', skew = 0, okAt = 0, timer, frame, built = '', shown = new Set();
const view = { t: null, playing: false, speed: 60, part: null, attempt: null, beat: null, doc: null, filter: 'all', wall: 'notes', open: new Set() };
const fig = { parts: new Map(), gates: [], lines: [], docs: new Map() };

const now = () => Date.now() + skew;
const end = () => run.endedAt ?? now();
/** Nobody works any more. It is won when what the ensemble was for passed its check. */
const over = t => run.endedAt !== null && t >= run.endedAt;
const won = t => over(t) && Boolean(run.commit);
const moment = () => view.t ?? end();
const span = ms => { const x = Math.max(0, Math.round(ms / 1000)); return x < 60 ? `${x} s` : x < 3600 ? `${Math.floor(x / 60)} min${x % 60 ? ` ${x % 60} s` : ''}` : `${Math.floor(x / 3600)} h ${Math.floor(x % 3600 / 60)} min`; };
const watch = ms => { const x = Math.max(0, Math.floor(ms / 1000)); return `${x >= 3600 ? `${Math.floor(x / 3600)}:` : ''}${String(Math.floor(x % 3600 / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`; };
const hour = at => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const names = list => list.length < 2 ? list.join('') : `${list.slice(0, -1).join(', ')} ${T.and} ${list.at(-1)}`;
const partOf = key => run.parts.find(p => p.key === key);
/** The parts that a check can pass. A checker only gives its opinion. */
const judged = () => run.parts.filter(p => !p.checker);
const put = (el, text) => { if (el.textContent !== text) el.textContent = text; };
const mark = (el, key, value) => { if (el.dataset[key] !== value) el.dataset[key] = value; };

/* ---------- What was going on at t ---------- */

function tryAt(a, part, t) {
  const by = at => at !== null && at <= t;
  if (by(a.verdictAt)) return a.outcome === 'passed' ? 'passed' : 'failed';
  if (by(a.endedAt)) return part.checker ? 'advised' : !a.commit ? 'failed' : by(a.checkAt) ? 'checking' : 'delivered';
  if (by(a.startedAt)) return 'working';
  return part.after.some(k => partOf(k) && partAt(partOf(k), t).state !== 'passed') ? 'blocked' : 'queued';
}
function partAt(part, t) {
  const tries = part.attempts.filter(a => (a.askedAt ?? a.startedAt ?? 0) <= t);
  const a = tries.at(-1);
  return a ? { state: tryAt(a, part, t), a, n: tries.length } : { state: 'future', a: null, n: 0 };
}
function lineOf(part, { state, a, n }, t) {
  if (state === 'working') return T.steps[a.steps.filter(x => x.at <= t).at(-1)?.kind] ?? (n > 1 ? T.readsFix : T.readsTask);
  if (state === 'blocked') { const left = part.after.filter(k => partOf(k) && partAt(partOf(k), t).state !== 'passed'); return left.length > 2 ? T.waitsParts(left.length) : T.waitsFor(names(left)); }
  if (state === 'failed') return !a.commit ? T.undelivered : a.failures.length ? T.failedAt(a.failures[0].test || a.failures[0].file) : T.unchecked;
  if (state === 'passed') return n > 1 ? T.passedAt(n) : T.passedTitle;
  return T.said[state];
}
const NEWS = new Set(['worker-finished', 'verdict']);
function bossAt(t) {
  const { decisions, state, turns } = run.coordinator;
  if (won(t)) return { face: 'happy', text: T.finished, turns };
  if (view.t === null) {
    const thinking = state === 'thinking' || state === 'starting';
    return { face: thinking ? 'scan' : state === 'idle' ? 'open' : 'shut', text: T.states[state.startsWith('needs a person') ? 'person' : state] ?? state, turns, thinking };
  }
  const news = Math.max(run.startedAt, ...run.feed.filter(m => m.at <= t && (NEWS.has(m.kind) || m.from === 'human')).map(m => m.at));
  const made = new Set(decisions.filter(d => d <= t));
  const thinking = Math.max(0, ...made) < news && decisions.some(d => d > t);
  return { face: thinking ? 'scan' : 'open', text: T.states[thinking ? 'thinking' : 'idle'], turns: made.size, thinking };
}
/** With nothing chosen it follows who is writing, and without one, who gave the last news. */
function followed(t) {
  const busy = run.parts.map(p => ({ p, ...partAt(p, t) })).filter(x => x.state === 'working').sort((a, b) => b.a.startedAt - a.a.startedAt)[0];
  return busy?.p ?? partOf(run.feed.filter(m => m.at <= t && m.part).at(-1)?.part) ?? run.parts[0];
}

function describe(m) {
  const name = m.part ?? T.team, boss = run.chief.name;
  switch (m.kind) {
    case 'worker-request': return T.asks(boss, name);
    case 'worker-finished': return m.commit ? T.delivers(name) : partOf(m.part)?.checker ? T.advises(name) : T.endsWithout(name);
    case 'verification-request': return T.sends(boss, name);
    case 'verdict': return m.outcome === 'passed' ? T.passes(name) : T.fails(name);
    case 'question': return T.questions(name);
    case 'decision': case 'rule': return T.decides(sender(m).name);
    default: return m.from === 'human' ? T.noteOfPerson : T.noteOf(sender(m).name);
  }
}

/* ---------- The figure ---------- */

function levels() {
  const depth = new Map();
  const of = (part, path = new Set()) => {
    if (depth.has(part.key)) return depth.get(part.key);
    if (path.has(part.key)) return 0;
    path.add(part.key);
    const d = Math.max(-1, ...part.after.map(partOf).filter(Boolean).map(p => of(p, path))) + 1;
    depth.set(part.key, d);
    return d;
  };
  const columns = [];
  for (const part of run.parts) (columns[of(part)] ??= []).push(part);
  return columns.filter(Boolean);
}

/** Built once for each set of parts. After that only states change, so that no animation is cut. */
function build() {
  const columns = levels();
  const key = JSON.stringify([run.id, columns.map(c => c.map(p => p.key))]);
  if (key === built) return;
  built = key;
  fig.parts.clear();
  fig.gates = [];
  const flow = $('flow');
  flow.style.gridTemplateColumns = ['96px', ...columns.flatMap((_, i) => [i ? 'minmax(0, 1fr)' : 'minmax(0, 1.5fr)', '42px']), '74px'].join(' ');
  fig.boss = { el: h('div.boss', { data: { face: 'open' } }, h('b', {}, run.chief.name), bot(), h('span'), h('span')) };
  fig.goal = h('div.goal', {}, parcel(), h('b', {}, T.delivery), h('span'));
  const head = (from, to, ...text) => h('div.head', { css: { gridColumn: `${from} / ${to}` } }, ...text);
  const last = columns.length * 2 + 2, several = columns.length > 1;
  const [divides, gates, leaves] = T.head(run.chief.name).map(line => line.map(x => typeof x === 'string' ? x : h(`span.c-${x[0]}`, {}, x[1])));
  flow.replaceChildren(
    head(1, 3, divides), ...(columns.length ? [head(3, several ? last - 1 : last + 1, gates)] : []), ...(several ? [head(last - 1, last + 1, leaves)] : []),
    h('div.col', {}, fig.boss.el),
    ...columns.flatMap((list, i) => {
      const gate = { el: h('div.gate', {}, shield()), keys: list.map(p => p.key), segs: [], ports: [] };
      for (let n = 0; n <= list.length; n++) { const seg = h('div.seg'); gate.segs.push(seg); gate.el.append(seg); }
      for (const p of list) { const port = h('div.port', { data: { key: p.key } }, stop()); gate.ports.push(port); gate.el.append(port); }
      fig.gates.push(gate);
      return [h('div.col', {}, list.map(part => {
        const el = h('button.part', { type: 'button', data: { key: part.key, state: 'future', face: 'shut' }, onclick: () => pick(part.key), onmouseenter: () => spot(part.key), onmouseleave: () => spot(null), onfocus: () => spot(part.key), onblur: () => spot(null) },
          bot(), h('span.bubble', { 'aria-hidden': 'true' }, glyph('say')), h('span.words', {}, h('b', {}, part.key), h('span.line-text')), h('span.age'));
        fig.parts.set(part.key, { el, gate: i });
        return el;
      })), gate.el];
    }),
    h('div.col', {}, fig.goal));
  layout();
}

const curve = (x1, y1, x2, y2) => { const b = Math.max(14, (x2 - x1) * .52); return `M${x1} ${y1}C${x1 + b} ${y1} ${x2 - b} ${y2} ${x2} ${y2}`; };
/** Measures where each piece is and draws the lines between them. */
function layout() {
  if (!built) return;
  const area = $('figure').getBoundingClientRect();
  const box = el => { const r = el.getBoundingClientRect(); return { l: r.left - area.left, r: r.right - area.left, t: r.top - area.top, b: r.bottom - area.top, y: r.top - area.top + r.height / 2, x: r.left - area.left + r.width / 2 }; };
  const lines = [];
  const add = (role, from, to, d, arrow = true) => lines.push({ role, from, to, el: s('path.line', { d, 'marker-end': arrow && 'url(#tip-arrow)' }) });
  const boss = box(fig.boss.el.querySelector('.bot'));
  const goal = box(fig.goal.querySelector('svg'));
  for (const gate of fig.gates) {
    gate.box = box(gate.el);
    gate.y = gate.keys.map(k => box(fig.parts.get(k).el).y - gate.box.t);
    gate.ports.forEach((port, i) => { port.style.top = `${gate.y[i]}px`; });
  }
  for (const part of run.parts) {
    const piece = fig.parts.get(part.key);
    if (!piece) continue;
    const me = box(piece.el), mid = fig.gates[piece.gate].box.x;
    if (!part.after.some(partOf)) add('ask', '@boss', part.key, curve(boss.r + 9, boss.y, me.l - 5, me.y));
    add('out', part.key, part.key, `M${me.r + 4} ${me.y}H${mid - 19}`);
    add('through', part.key, part.key, `M${me.r + 4} ${me.y}H${mid + 12}`, false);
    const next = run.parts.filter(p => p.after.includes(part.key));
    for (const p of next) { const to = box(fig.parts.get(p.key).el); add('next', part.key, p.key, curve(mid + 12, me.y, to.l - 5, to.y)); }
    if (!next.length && !part.checker) add('next', part.key, '@goal', curve(mid + 12, me.y, goal.l - 8, goal.y));
  }
  const first = $('docs').firstElementChild;
  if (first) {
    const doc = box(first), x = boss.x, below = box(fig.boss.el).b + 6;
    add('record', '@boss', '@log', `M${x} ${below}V${doc.y - 14}Q${x} ${doc.y} ${x + 14} ${doc.y}H${doc.l - 8}`);
    lines.at(-1).el.classList.add('record');
  }
  fig.lines = lines;
  fig.cone = s('path.cone');
  $('lines').replaceChildren(fig.cone, ...lines.map(l => l.el));
  aim();
  paintFlow(moment());
}

/** The cone from the chosen document to who reads it. */
function aim() {
  const doc = fig.docs.get(fig.reading)?.el;
  const face = $('reader').querySelector('.person');
  if (!doc || !face || !fig.cone) return;
  const f = $('figure').getBoundingClientRect(), a = doc.getBoundingClientRect(), b = face.getBoundingClientRect();
  const [x, y, r, px, py] = [a.left + a.width / 2 - f.left, a.top + a.height / 2 - f.top, 21, b.left - f.left - 5, b.top + b.height / 2 - f.top];
  const angle = Math.atan2(py - y, px - x), at = d => `${x + Math.cos(angle + d) * r} ${y + Math.sin(angle + d) * r}`;
  fig.cone.setAttribute('d', innerWidth <= 760 ? '' : `M${px} ${py}L${at(-1.35)}A${r} ${r} 0 1 0 ${at(1.35)}Z`);
}

function spot(key) {
  const near = new Set([key]);
  for (const line of fig.lines) {
    const on = key === null || line.from === key || line.to === key || line.role === 'record';
    if (on) near.add(line.from).add(line.to);
    line.el.classList.toggle('dim', !on);
  }
  for (const [k, { el }] of fig.parts) el.classList.toggle('dim', key !== null && !near.has(k));
}

const FACE = { working: 'scan', delivered: 'open', advised: 'open', checking: 'open', passed: 'happy', failed: 'cross' };
const TONES = ['work', 'soft', 'ok', 'no', 'feed'];
function toneOf({ role, from, to }, states) {
  const state = states.get(role === 'ask' ? to : from)?.state;
  if (role === 'ask') return state === 'working' ? 'work' : state === 'future' || state === 'blocked' ? '' : 'soft';
  if (role === 'out') return state === 'delivered' || state === 'checking' ? 'work' : state === 'failed' ? 'no' : '';
  if (role === 'next') return state !== 'passed' ? '' : states.get(to)?.state === 'working' ? 'feed' : 'ok';
  return role === 'through' ? 'ok' : '';
}
function paintFlow(t) {
  const states = new Map(run.parts.map(p => [p.key, partAt(p, t)]));
  if (!fig.boss) return states;
  for (const part of run.parts) {
    const el = fig.parts.get(part.key)?.el;
    if (!el) continue;
    const is = states.get(part.key);
    mark(el, 'state', is.state);
    mark(el, 'face', FACE[is.state] ?? 'shut');
    el.classList.toggle('on', view.part === part.key);
    // The bubble lasts as long as it takes to see it, also at 120×.
    el.classList.toggle('talks', run.feed.some(m => NOTES.has(m.kind) && !['human', 'coordinator'].includes(m.from) && m.part === part.key && m.at <= t && t - m.at < (view.playing ? 2200 * view.speed : 15000)));
    const text = lineOf(part, is, t);
    if (el.title !== text) { el.title = text; put(el.querySelector('.line-text'), text); }
    put(el.querySelector('.age'), is.state === 'working' ? watch(t - is.a.startedAt) : ['checking', 'delivered'].includes(is.state) ? watch(t - is.a.endedAt) : '');
  }
  for (const gate of fig.gates) {
    const open = gate.keys.map(k => states.get(k)?.state === 'passed' ? 13 : 0);
    gate.keys.forEach((k, i) => mark(gate.ports[i], 'state', states.get(k)?.state ?? 'future'));
    gate.el.classList.toggle('busy', gate.keys.some(k => states.get(k)?.state === 'checking'));
    gate.segs.forEach((seg, i) => {
      const top = i ? gate.y[i - 1] + 1 + open[i - 1] : 30;
      const bottom = i < gate.y.length ? gate.y[i] - 1 - open[i] : gate.box.b - gate.box.t - 8;
      seg.style.top = `${top}px`;
      seg.style.height = `${Math.max(0, bottom - top)}px`;
    });
  }
  for (const line of fig.lines) {
    if (line.role === 'record') continue;
    const tone = toneOf(line, states), passed = states.get(line.from)?.state === 'passed';
    for (const c of TONES) line.el.classList.toggle(c, c === tone);
    if (line.role === 'out') line.el.style.display = passed ? 'none' : '';
    if (line.role === 'through') line.el.style.display = passed ? '' : 'none';
  }
  const boss = bossAt(t);
  mark(fig.boss.el, 'face', boss.face);
  fig.boss.el.classList.toggle('thinking', Boolean(boss.thinking));
  const [state, count] = fig.boss.el.querySelectorAll('span');
  put(state, boss.text);
  put(count, T.decisions(boss.turns));
  const done = won(t);
  fig.goal.classList.toggle('done', done);
  put(fig.goal.querySelector('span'), done ? run.commit.slice(0, 8) : T.pending);
  return states;
}

/** A dot travels along a line only when something really happened. */
function spark(line, tone, back) {
  if (!line || document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const length = line.el.getTotalLength(), dot = s('circle', { r: 6, css: { fill: `var(--${tone})` } });
  const from = performance.now();
  $('sparks').append(dot);
  const go = at => {
    const k = Math.max(0, Math.min(1, (at - from) / 750)), ease = k < .5 ? 2 * k * k : 1 - (2 - 2 * k) ** 2 / 2;
    const p = line.el.getPointAtLength(length * (back ? 1 - ease : ease));
    dot.setAttribute('cx', p.x); dot.setAttribute('cy', p.y);
    if (k < 1) requestAnimationFrame(go); else dot.remove();
  };
  go(from);
}
function fire(m) {
  const of = role => fig.lines.filter(l => l.role === role && (role === 'ask' ? l.to : l.from) === m.part);
  if (m.kind === 'worker-request') spark(of('ask')[0], 'work');
  if (m.kind === 'worker-finished' && m.commit) spark(of('out')[0], 'work');
  if (m.kind === 'verdict') { if (m.outcome === 'passed') of('next').forEach(l => spark(l, 'ok')); else spark(of('ask')[0], 'no', true); }
  spark(fig.lines.find(l => l.role === 'record'), 'blue');
  const doc = fig.docs.get(m.id)?.el;
  if (doc) { doc.classList.remove('pop'); void doc.offsetWidth; doc.classList.add('pop'); }
}

/* ---------- The log ---------- */

function buildDocs() {
  let grew = false;
  const ids = new Set(run.feed.map(m => m.id));
  for (const [id, { el }] of fig.docs) if (!ids.has(id)) { el.remove(); fig.docs.delete(id); }
  for (const m of run.feed) {
    if (fig.docs.has(m.id)) continue;
    const tone = m.kind === 'verdict' ? m.outcome === 'passed' ? 'good' : 'bad' : m.kind === 'worker-finished' && !m.commit && !partOf(m.part)?.checker ? 'bad' : 'usual';
    const el = h(`button.${tone}`, { type: 'button', 'aria-label': `${hour(m.at)}, ${describe(m)}`, onclick: () => { view.doc = view.doc === m.id ? null : m.id; if (view.t !== null && m.at > view.t) seek(m.at); else update(); },
      onmousemove: e => tip(e, `${watch(m.at - run.startedAt)}  ${describe(m)}`), onmouseleave: e => tip(e) }, sheet());
    fig.docs.set(m.id, { el, m });
    $('docs').append(el);
    grew = true;
  }
  return grew;
}
function buildFilters() {
  $('filters').replaceChildren(...Object.entries(T.filters).map(([key, name]) => h('button', { type: 'button', 'aria-pressed': String(view.filter === key), onclick: () => { view.filter = key; view.doc = null; buildFilters(); update(); } }, name)));
}
const fits = m => view.filter === 'all' || (view.filter === 'notes' ? NOTES.has(m.kind) : m.kind === view.filter);

function prose(id, text, lines = 4) {
  if (!text) return [];
  const long = text.length > lines * 60 || text.split('\n').length > lines, open = view.open.has(id);
  return [h('p', { class: `prose${long && !open ? ' short' : ''}` }, text), long && h('button.link', { type: 'button', 'aria-expanded': String(open), onclick: () => { if (open) view.open.delete(id); else view.open.add(id); update(); } }, open ? T.less : T.more)];
}
function paintLog(t) {
  let last = null;
  for (const [id, { el, m }] of fig.docs) {
    el.classList.toggle('future', m.at > t);
    el.classList.toggle('off', !fits(m));
    if (m.at <= t && fits(m)) last = id;
  }
  const id = view.doc && fig.docs.has(view.doc) ? view.doc : last;
  for (const [k, { el }] of fig.docs) el.classList.toggle('on', k === id);
  fig.reading = id;
  const key = `${id} ${view.open.has(id)}`;
  if (fig.read === key) return;
  fig.read = key;
  const m = fig.docs.get(id)?.m;
  $('reader').replaceChildren(person(),
    h('div', {}, m ? [h('b', {}, describe(m)), h('time', {}, `${T.minute} ${watch(m.at - run.startedAt)}${m.commit ? T.commitOf(m.commit) : ''}`), ...prose(id, m.text)] : h('b', {}, T.nothing)));
  aim();
}

/* ---------- The board: what they tell each other to stay out of the way ---------- */

const WALL = 6;
const inWall = (m, which) => T.kinds[m.kind] && (which === 'all' || (which === 'person' ? m.from === 'human' || m.to === 'human' : NOTES.has(m.kind)));
/** A face and a name for everybody: an agent, who leads, or the operator. */
function who(id) {
  if (id === 'human') return { tone: 'human', name: T.operator };
  if (id === 'coordinator') return { tone: 'chief', name: run.chief.name };
  if (id === 'all') return { tone: 'all', name: T.everyone };
  return { tone: 'agent', name: id ?? run.writer.name };
}
const sender = m => who(['human', 'coordinator'].includes(m.from) ? m.from : m.part);
const face = ({ tone }) => tone === 'human' ? person() : tone === 'all' ? h('span.crowd', {}, bot(), bot()) : bot();
function sticky(m, fresh) {
  const from = sender(m), to = who(m.kind === 'worker-request' ? m.part : m.to), again = m.kind === 'worker-request' && partOf(m.part)?.attempts[0]?.id !== m.id;
  const label = again ? T.fix : m.kind === 'worker-finished' && !m.commit ? partOf(m.part)?.checker ? T.opinion : T.undeliveredTag : T.kinds[m.kind];
  const secret = m.from === 'human' && m.to === 'coordinator';
  return h(`article.sticky.${from.tone}${fresh ? '.new' : ''}`, {},
    h('header', { data: { face: 'open' } }, h(`span.who.${from.tone}`, {}, face(from), h('b', {}, from.name)), s('svg.to', { viewBox: '0 0 18 10', 'aria-label': T.to }, s('path', { d: 'M1 5h15M12 1l4 4-4 4' })), h(`span.who.${to.tone}`, {}, face(to), h('b', {}, to.name))),
    ...prose(m.id, m.text || T.noText, 3),
    h('footer', {}, h(`span.tag.${m.kind}`, {}, label), secret && h('span.secret', { title: T.onlyWhy(run.chief.name) }, s('svg', { viewBox: '0 0 12 14', 'aria-hidden': 'true' }, s('path', { d: 'M3 6V4a3 3 0 0 1 6 0v2M2 6h8v7H2z' })), T.only(run.chief.name)), h('time', {}, watch(m.at - run.startedAt))));
}
function paintWall(t, fresh) {
  const said = run.feed.filter(m => m.at <= t), of = which => said.filter(m => inWall(m, which)).reverse();
  const all = of(view.wall), whole = view.open.has('wall'), list = whole ? all : all.slice(0, WALL);
  const counts = Object.keys(T.walls).map(which => of(which).length);
  const key = JSON.stringify([view.wall, whole, list.map(m => [m.id, view.open.has(m.id)]), counts]);
  if (key === fig.wall) return;
  fig.wall = key;
  $('wall-filters').replaceChildren(...Object.entries(T.walls).map(([which, name], i) => h('button', { type: 'button', 'aria-pressed': String(view.wall === which), onclick: () => { view.wall = which; view.open.delete('wall'); update(); } }, `${name} `, h('i', {}, String(counts[i])))));
  const mine = of('notes').filter(m => sender(m).tone === 'agent').length;
  put($('wall-line'), `${T.wall} ${mine ? T.wallMine(mine) : over(t) ? T.wallNone : T.wallYet}`);
  $('wall').replaceChildren(...list.map(m => sticky(m, fresh.has(m.id))), ...(list.length ? [] : [h('p.empty', {}, T.empty)]));
  $('wall-more').hidden = all.length <= WALL;
  put($('wall-more'), whole ? T.last : T.every(all.length));
}

/* ---------- The time ---------- */

function tip(event, text) {
  const el = $('tip');
  el.hidden = !text;
  if (!text) return;
  put(el, text);
  const { width, height } = el.getBoundingClientRect();
  el.style.left = `${Math.min(innerWidth - width - 8, Math.max(8, event.clientX - width / 2))}px`;
  el.style.top = `${event.clientY - height - 14 < 8 ? event.clientY + 18 : event.clientY - height - 14}px`;
}

function paintTime() {
  const { startedAt: from, parts } = run, to = end(), total = Math.max(60000, to - from);
  const at = x => `${Math.max(0, Math.min(100, (x - from) / total * 100))}%`;
  const hover = text => ({ onmousemove: e => tip(e, text), onmouseleave: e => tip(e) });
  const lanes = parts.flatMap(p => [h(`button.lane-name${view.part === p.key ? '.on' : ''}`, { type: 'button', onclick: () => pick(p.key) }, p.key),
    h('div.lane', {}, p.attempts.map((a, i) => {
      const last = i === p.attempts.length - 1, until = a.endedAt ?? to, nth = T.attempt(p.key, i + 1);
      const checked = a.verdictAt ?? (last && a.commit ? to : p.attempts[i + 1]?.askedAt ?? until);
      const bar = (kind, x, y, text, live) => h(`button.bar.${kind}${live ? '.now' : ''}${kind === 'write' && a.id === view.attempt ? '.on' : ''}`, { type: 'button', 'aria-label': `${nth}: ${text}`, css: { left: at(x), width: `${Math.max(0, (Math.min(y, to) - x) / total * 100)}%` }, onclick: () => pick(p.key, a.id), ...hover(`${nth}\n${text}`) });
      return [a.askedAt && (a.startedAt ?? to) - a.askedAt > 3000 && bar('queue', a.askedAt, a.startedAt ?? to, T.inQueue(span((a.startedAt ?? to) - a.askedAt))),
        a.startedAt && bar('write', a.startedAt, until, T.writing(span(until - a.startedAt)), !a.endedAt),
        a.endedAt && a.commit && checked > a.endedAt && bar('check', a.endedAt, checked, T.waiting(span(checked - a.endedAt)), last && !a.verdictAt),
        a.verdictAt && h(`span.mark.${a.outcome === 'passed' ? 'passed' : 'failed'}`, { css: { left: at(a.verdictAt) }, ...hover(`${nth}\n${T.judged(a.outcome === 'passed', hour(a.verdictAt))}${a.failures[0] ? `\n${a.failures[0].test}` : ''}`) }, s('svg', { viewBox: '0 0 16 16' }, s('path', { d: a.outcome === 'passed' ? 'M4.5 8.5l2.5 2.5 4.5-5' : 'M5.3 5.3l5.4 5.4m0-5.4l-5.4 5.4' })))];
    }))]);
  const every = [1, 2, 5, 10, 15, 30, 60, 120].find(m => total / 60000 / m <= 8) ?? 240;
  const axis = Array.from({ length: Math.floor(total / 60000 / every) + 1 }, (_, i) => i * every);
  fig.veil = h('div.veil', { hidden: true });
  $('gantt').replaceChildren(h('span.lane-name', {}, run.chief.name), h('div.lane', {}, [...new Set(run.coordinator.decisions)].map(d => h('span.tick', { css: { left: at(d) }, ...hover(`${T.decidesAt(run.chief.name)}\n${hour(d)}`) }))),
    ...lanes, h('span'), h('div.axis', {}, axis.map(m => h('span', { css: { left: at(from + m * 60000) } }, m ? `${m} min` : '0'))), fig.veil);
}
/** Every second counts once, so that the sum is what the run took. */
function paintSplit() {
  const from = run.startedAt, to = end(), tries = run.parts.flatMap(p => p.attempts.map((a, i) => ({ ...a, first: i === 0 })));
  const cuts = [...new Set([from, to, ...tries.flatMap(a => [a.startedAt, a.endedAt, a.checkAt, a.verdictAt])])].filter(x => x !== null && x >= from && x <= to).sort((a, b) => a - b);
  const sum = { fresh: 0, again: 0, tests: 0, plan: 0 };
  cuts.slice(1).forEach((next, i) => {
    const t = cuts[i], writing = tries.filter(a => a.startedAt !== null && a.startedAt <= t && (a.endedAt ?? to) > t);
    const testing = tries.some(a => a.checkAt !== null && a.checkAt <= t && (a.verdictAt ?? tries.filter(b => b.askedAt > a.checkAt).map(b => b.askedAt).sort((x, y) => x - y)[0] ?? to) > t);
    sum[writing.some(a => a.first) ? 'fresh' : writing.length ? 'again' : testing ? 'tests' : 'plan'] += next - t;
  });
  const lost = tries.filter(a => a.outcome && a.outcome !== 'passed').length;
  $('split').replaceChildren(h('p', {}, h('b', {}, T.ofNew(span(sum.fresh), span(to - from))), T.wereNew, sum.again > 0 ? [T.fixing, h('b', {}, span(sum.again)), lost ? T.because(lost) : '.'] : T.noFixes),
    h('div.parts-bar', {}, Object.entries(sum).filter(([, ms]) => ms > 0).map(([key, ms]) => h(`div.${key}`, { css: { flex: `${ms} 1 76px` } }, h('i'), h('b', {}, span(ms)), key === 'plan' ? T.split.plan(run.chief.name) : T.split[key]))));
}
function paintVeil(t) {
  if (!fig.veil) return;
  fig.veil.hidden = view.t === null;
  const lane = $('gantt').querySelector('.axis');
  if (view.t !== null && lane) fig.veil.style.left = `${lane.offsetLeft + lane.offsetWidth * Math.min(1, (t - run.startedAt) / Math.max(60000, end() - run.startedAt))}px`;
}

/* ---------- The turn of one agent, step by step ---------- */

function current() {
  const t = moment(), part = partOf(view.part) ?? followed(t);
  if (!part) return null;
  const a = part.attempts.find(x => x.id === view.attempt) ?? partAt(part, t).a ?? part.attempts[0];
  return a ? { part, a, n: part.attempts.indexOf(a) + 1 } : null;
}
function beats(part, a) {
  const list = [{ kind: 'ask', at: a.askedAt ?? a.startedAt, label: part.attempts[0] === a ? T.makes(run.chief.name) : T.wantsFix(run.chief.name) }];
  for (const step of a.steps) {
    const last = list.at(-1), label = T.steps[step.kind];
    if (last.kind === 'act' && last.label === label) last.steps.push(step); else list.push({ kind: 'act', at: step.at, label, steps: [step] });
  }
  if (a.endedAt) list.push({ kind: 'say', at: a.endedAt, label: part.checker ? T.opines : a.commit ? T.handsIn : T.endsNot });
  if (a.verdictAt) list.push({ kind: a.outcome === 'passed' ? 'good' : 'bad', at: a.verdictAt, label: a.outcome === 'passed' ? T.testsPass : a.failures.length ? T.testsFail : T.noResult });
  else if (a.commit) list.push({ kind: 'check', at: a.checkAt ?? a.endedAt, label: part.attempts.at(-1) === a ? T.checks : T.noVerdict });
  return list;
}
const diffs = new Map();
async function showDiff(a) {
  const id = 'diff' + a.id;
  if (view.open.has(id)) view.open.delete(id);
  else {
    if (!diffs.has(a.commit)) {
      try { const answer = await fetch(`/code?commit=${a.commit}&id=${run.id}`); diffs.set(a.commit, answer.ok ? await answer.text() : T.codeGone); } catch { return; }
    }
    view.open.add(id);
  }
  update();
}
function diffOf(a) {
  const lines = (diffs.get(a.commit) ?? '').split('\n').filter(l => !/^(?:index|new file|deleted file|---|similarity) ?/.test(l)).slice(0, 1500);
  return h('div.diff', { tabindex: 0, role: 'region', 'aria-label': T.codeOf }, h('pre', {}, lines.map(l => l.startsWith('diff ') ? null : l.startsWith('+++') ? h('span.file', {}, l.slice(6)) : h(`span${l.startsWith('+') ? '.add' : l.startsWith('-') ? '.del' : l.startsWith('@@') ? '.hunk' : ''}`, {}, l || ' '))));
}
function panelOf(part, a, beat) {
  const copy = text => h('button.chip', { type: 'button', title: T.copy, onclick: async e => { const el = e.currentTarget; try { await navigator.clipboard.writeText(text); put(el, T.copied); } catch { put(el, text); } setTimeout(() => put(el, text.slice(0, 8)), 1400); } }, text.slice(0, 8));
  switch (beat.kind) {
    case 'ask': return [h('h3', {}, T.askedBy(run.chief.name)), ...prose('task' + a.id, a.task, 6)];
    case 'act': return [h('h3', {}, `${beat.label}${beat.steps.length > 1 ? T.times(beat.steps.length) : ''}`), ...beat.steps.map(x => h('code', {}, x.text))];
    case 'say': return [h('h3', {}, T.answered), ...prose('said' + a.id, a.said ?? a.reason ?? T.noSummary, 6), h('div.meta', {}, T.wrote(span(a.endedAt - a.startedAt)), a.commit && copy(a.commit), a.files.map(f => h('span.chip', {}, f)), a.commit && h('button.link', { type: 'button', 'aria-expanded': String(view.open.has('diff' + a.id)), onclick: () => showDiff(a) }, view.open.has('diff' + a.id) ? T.hideCode : T.showCode)), view.open.has('diff' + a.id) && diffOf(a)];
    case 'good': return [h('h3', {}, T.passedTitle), h('p.prose', {}, T.passedAll(span(a.verdictAt - (a.checkAt ?? a.endedAt))))];
    case 'bad': return [h('h3', {}, T.whyNot), a.failures.length ? a.failures.map(f => h('div.fail', {}, h('b', {}, f.test || f.file), h('code', {}, f.error))) : h('p.prose', {}, T.noEnd), a.more > 0 && h('p.prose', {}, T.unseen(a.more))];
    default: return [h('h3', {}, beat.label), h('p.prose', {}, part.attempts.at(-1) === a ? T.cleanCopy : T.cut)];
  }
}
function paintTurn(t) {
  const is = current();
  $('turn').hidden = !is;
  if (!is) return;
  const { part, a, n } = is, list = beats(part, a);
  const index = view.beat !== null && list[view.beat] ? view.beat : Math.max(0, list.findLastIndex(b => b.at <= t));
  const states = part.attempts.map(x => (x.askedAt ?? 0) <= t ? tryAt(x, part, t) : 'future');
  const key = JSON.stringify([a.id, list.map(b => [b.label, b.steps?.length]), states, index, view.open.has('task' + a.id), view.open.has('said' + a.id), view.open.has('diff' + a.id)]);
  if (key !== fig.turn) {
    const kept = fig.turnTry === a.id ? $('script').firstElementChild?.scrollLeft : null;
    fig.turn = key;
    fig.turnTry = a.id;
    $('t-turn').replaceChildren(T.worked[0], h('span.c-work', {}, part.key), T.worked[1], part.attempts.length > 1 ? T.ofTries(n, part.attempts.length) : '');
    $('tries').replaceChildren(...(part.attempts.length > 1 ? part.attempts.map((x, i) => h(`button.${states[i]}`, { type: 'button', 'aria-pressed': String(x === a), 'aria-label': T.attemptN(i + 1), onclick: () => { if (x !== a) pick(part.key, x.id); } }, h('i'), String(i + 1))) : []));
    const beat = list[index], tone = beat.kind === 'check' ? 'say' : beat.kind, stem = h('i');
    const rail = h('div.rail', {}, list.map((b, i) => h(`button.beat.${b.kind}${i === index ? '.on' : ''}`, { type: 'button', onclick: () => { view.beat = i; view.part = part.key; view.attempt = a.id; view.playing = false; update(); } },
      h('span.label', {}, b.label), h('span.icon', {}, glyph(b.kind), b.steps?.length > 1 && h('span.count', {}, String(b.steps.length))), h('span.when', {}, watch(b.at - run.startedAt)))));
    const track = h('div.track', { onscroll: () => { stem.style.left = `${chosen.offsetLeft + chosen.offsetWidth / 2 - track.scrollLeft}px`; } }, rail);
    const chosen = rail.children[index];
    $('script').replaceChildren(track, h(`div.stem.${tone}`, {}, stem), h(`div.panel.${tone}`, {}, panelOf(part, a, beat)));
    track.scrollLeft = kept ?? 0;
    const left = chosen.offsetLeft - track.scrollLeft;
    if (left < 0 || left + chosen.offsetWidth > track.clientWidth) track.scrollLeft = chosen.offsetLeft - track.clientWidth / 2;
    stem.style.left = `${chosen.offsetLeft + chosen.offsetWidth / 2 - track.scrollLeft}px`;
  }
  $('script').querySelectorAll('.beat').forEach((el, i) => el.classList.toggle('future', list[i].at > t));
}

/* ---------- The whole ---------- */

function headline(states, t) {
  const all = judged(), of = (...kinds) => run.parts.filter(p => kinds.includes(states.get(p.key).state)).map(p => p.key);
  const count = T.count(all.filter(p => states.get(p.key).state === 'passed').length, all.length);
  const c = (tone, text) => h(`span.c-${tone}`, {}, text);
  const live = view.t === null, state = run.coordinator.state, boss = run.chief.name;
  if (won(t)) return [T.done[0], c('ok', count), T.done[1](span(run.endedAt - run.startedAt))];
  if (live && state.startsWith('needs a person')) return [c('no', T.needs[0]), T.needs[1](count)];
  if (live && state === 'paused') return [T.pausedAt(count)];
  if (over(t)) return [T.rests(count)];
  const [work, check, bad] = [of('working'), of('checking', 'delivered'), of('failed')];
  if (work.length) return [work.length > 1 ? T.writeN : T.write1, c('work', names(work)), `; ${count}`];
  if (check.length) return [T.checking, c('blue', names(check)), `; ${count}`];
  if (bad.length) return [T.fixes(boss), c('no', names(bad)), `; ${count}`];
  return [run.parts.length && of('future').length < run.parts.length ? T.prepares(boss, count) : T.divides(boss)];
}

function update(animate) {
  if (!run) return;
  const t = moment();
  const visible = run.feed.filter(m => m.at <= t);
  const fresh = animate === true ? visible.filter(m => !shown.has(m.id)) : [];
  shown = new Set(visible.map(m => m.id));
  const states = paintFlow(t);
  const title = h('h1', {}, headline(states, t));
  if ($('headline').textContent !== title.textContent) $('headline').replaceChildren(...title.childNodes);
  paintLog(t);
  paintWall(t, new Set(fresh.map(m => m.id)));
  paintVeil(t);
  paintTurn(t);
  const length = Math.max(1, end() - run.startedAt), k = Math.min(1, (t - run.startedAt) / length);
  $('seek').value = String(Math.round(k * 1000));
  $('seek').style.setProperty('--at', `${k * 100}%`);
  $('seek').setAttribute('aria-valuetext', `${T.minute} ${watch(t - run.startedAt)}`);
  put($('clock'), watch(t - run.startedAt));
  put($('clock-end'), watch(length));
  $('to-live').hidden = view.t === null;
  put($('to-live'), run.endedAt ? T.toEnd : T.toNow);
  put($('speed'), `${view.speed}×`);
  const label = view.playing ? T.pause : view.t === null ? T.replay : T.go;
  if ($('play').textContent !== label) $('play').replaceChildren(s('svg', { viewBox: '0 0 14 14', 'aria-hidden': 'true' }, s('path', { d: view.playing ? 'M1 0h4v14H1zM9 0h4v14H9z' : 'M1 0l12 7-12 7z' })), label);
  const silent = Date.now() - okAt > 8000, live = $('live');
  live.className = `live${silent ? ' off' : view.t !== null ? ' past' : run.endedAt ? ' ended' : ''}`;
  put(live, silent ? T.lost : view.t !== null ? T.past : run.endedAt ? run.commit ? T.ended : T.resting : T.live);
  document.title = T.title(judged().filter(p => states.get(p.key).state === 'passed').length, judged().length);
  fresh.forEach(fire);
}

function pick(key, attempt = null) {
  const same = view.part === key && view.attempt === attempt;
  Object.assign(view, { part: same ? null : key, attempt: same ? null : attempt, beat: null });
  // A chosen attempt is shown whole, not up to where the replay was.
  if (!same && attempt) { view.t = null; view.playing = false; }
  paintTime();
  update();
  if (!same) $('turn').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}
function seek(t) {
  Object.assign(view, { t: t >= end() - 500 ? null : Math.max(run.startedAt, t), beat: null, attempt: null });
  update();
}
function play(on) {
  view.playing = on;
  cancelAnimationFrame(frame);
  if (on && view.t === null) { Object.assign(view, { t: run.startedAt, doc: null, beat: null, attempt: null, part: null }); paintTime(); shown = new Set(); }
  update();
  if (!on) return;
  let before = performance.now();
  const go = at => {
    if (!view.playing) return;
    view.t += Math.max(0, Math.min(200, at - before)) * view.speed;
    before = at;
    if (view.t >= end()) { view.t = null; view.playing = false; }
    update(true);
    if (view.playing) frame = requestAnimationFrame(go);
  };
  frame = requestAnimationFrame(go);
}

/** Another ensemble starts from an empty page. */
function forget() {
  run = undefined;
  built = tag = '';
  shown = new Set();
  Object.assign(view, { t: null, playing: false, part: null, attempt: null, beat: null, doc: null, open: new Set() });
  Object.assign(fig, { boss: undefined, goal: undefined, gates: [], lines: [], read: undefined, wall: undefined, turn: undefined });
  fig.parts.clear();
  fig.docs.clear();
  for (const id of ['docs', 'flow', 'lines', 'reader', 'split', 'gantt']) $(id).replaceChildren();
}
function paintPicker(ensembles) {
  const which = $('which'), key = JSON.stringify(ensembles);
  which.hidden = ensembles.length < 2;
  if (key !== fig.picker) which.replaceChildren(...ensembles.map(e => h('option', { value: e.id }, e.name)));
  fig.picker = key;
  if (run) which.value = run.id;
}
async function refresh() {
  clearTimeout(timer);
  const asked = location.hash.slice(1);
  try {
    const answer = await (await fetch(`/state?tag=${tag}&id=${encodeURIComponent(asked)}`, { cache: 'no-store' })).json();
    if (answer.error) throw Error(answer.error);
    if (asked !== location.hash.slice(1)) return;
    skew = answer.now - Date.now();
    okAt = Date.now();
    if (!answer.same) {
      if (run && run.id !== answer.data.run?.id) forget();
      const first = !run;
      tag = answer.tag;
      run = answer.data.run ?? undefined;
      paintPicker(answer.data.ensembles);
      if (!run) put($('headline'), T.none);
      else {
        put($('run'), run.name);
        const tries = run.parts.flatMap(p => p.attempts), bad = tries.filter(a => a.outcome && a.outcome !== 'passed').length;
        run.chief.name ||= T.coordinator;
        run.writer.name ||= T.agent;
        put($('subline'), T.about(run.chief.name, run.chief.model, run.writer.name, run.writer.model, tries.length, bad, hour(run.startedAt)));
        const grew = buildDocs();
        build();
        if (grew) layout();
        paintTime();
        paintSplit();
        update(!first && view.t === null);
      }
    } else if (run && !run.endedAt && view.t === null) { paintTime(); paintSplit(); update(); }
  } catch (error) { console.warn(error); }
  clearTimeout(timer);
  timer = setTimeout(refresh, document.hidden ? EVERY * 4 : EVERY);
}

function theme(next) { document.documentElement.dataset.theme = next; put($('theme'), next === 'dark' ? T.light : T.dark); }
theme(store.get('theme') ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
document.documentElement.lang = T.lang;
for (const el of document.querySelectorAll('[data-t]')) el.textContent = T[el.dataset.t];
for (const el of document.querySelectorAll('[data-label]')) el.setAttribute('aria-label', T[el.dataset.label]);
$('log-name').replaceChildren(h('b', {}, T.log[0]), T.log[1]);
put($('headline'), T.reading);
put($('language'), T.other[1]);
$('which').addEventListener('change', event => { location.hash = event.target.value; });
addEventListener('hashchange', () => { forget(); refresh(); });
$('wall-more').addEventListener('click', () => { if (view.open.has('wall')) view.open.delete('wall'); else view.open.add('wall'); update(); });
$('theme').addEventListener('click', () => { theme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'); store.set('theme', document.documentElement.dataset.theme); });
$('language').addEventListener('click', () => { store.set('language', T.other[0]); location.reload(); });
$('play').addEventListener('click', () => run && play(!view.playing));
$('to-live').addEventListener('click', () => { view.playing = false; seek(end()); });
$('speed').addEventListener('click', () => { view.speed = SPEEDS[(SPEEDS.indexOf(view.speed) + 1) % SPEEDS.length]; update(); });
$('seek').addEventListener('input', e => { if (!run) return; view.doc = null; seek(run.startedAt + Number(e.target.value) / 1000 * (end() - run.startedAt)); });
addEventListener('keydown', event => {
  if (!run || event.ctrlKey || event.metaKey || event.altKey || event.target.matches('input, select')) return;
  if (event.key === ' ' && !event.target.matches('button')) { event.preventDefault(); play(!view.playing); }
  if (event.key === 'Escape') { Object.assign(view, { part: null, attempt: null, beat: null, doc: null }); paintTime(); update(); }
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  const is = current(), list = is ? beats(is.part, is.a) : [];
  if (!list.length) return;
  event.preventDefault();
  const at = view.beat ?? Math.max(0, list.findLastIndex(b => b.at <= moment()));
  Object.assign(view, { part: is.part.key, attempt: is.a.id, beat: Math.max(0, Math.min(list.length - 1, at + (event.key === 'ArrowRight' ? 1 : -1))) });
  update();
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
new ResizeObserver(() => { if (run) { layout(); fig.turn = ''; update(); } }).observe($('figure'));
setInterval(() => { if (run && !view.playing) update(); }, 1000);
buildFilters();
refresh();

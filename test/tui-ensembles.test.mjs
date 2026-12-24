// The ensembles inside `silka ui`: pure functions over a made-up map. Only the last test uses a real journal and Ink.
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { render } from 'ink';
import React from 'react';
import { beginTurn } from '../src/silka/state.mjs';
import { createTurnLog } from '../src/silka/transcript.mjs';
import { App } from '../src/silka/ui.mjs';
import { FIRST_VIEW, ensembleFooterKeys, ensembleHint, ensembleKey, ensembleScreen } from '../src/silka/ui/ensembles.mjs';
import { fixture } from './worker-fixture.mjs';

const at = '2026-12-24T10:00:00.000Z';
const task = (id, more = {}) => ({ id, title: 'Task ' + id, name: null, after: [], waits: [], state: 'running', agent: null, commit: null, ...more });
const agent = (label, more = {}) => ({ label, sessionId: 's-' + label, state: 'running', turn: 1, title: 'Task of ' + label, asked: true, checks: null, delivery: null, verdict: null, ...more });
const message = (id, more = {}) => ({ id, at, from: 'human', to: 'coordinator', kind: 'message', text: 'message ' + id, ...more });
const made = (more = {}) => ({ id: '3f2a91bc-0000', name: 'Checkout rework', projectSessionId: 'p', createdAt: at, request: 'Split the checkout in modules and keep every test green',
  coordinator: { state: 'thinking', turns: 7 }, checks: { passed: 1, other: 1, pending: 1 },
  tasks: [
    task('t1', { name: 'store', title: 'store: Write the journal store', state: 'passed', agent: 'A', commit: '1a2b3c4d5e6f' }),
    task('t2', { name: 'parser', after: ['store'], title: 'parser: Parse what the coordinator answers', state: 'continued', agent: 'B' }),
    task('t3', { title: 'Look for what is wrong with the store', state: 'running', agent: 'C' }),
    task('t4', { title: 'Accept an empty answer too', state: 'failed', agent: 'B', commit: '9f8e7d6c5b4a' }),
    task('t5', { name: 'page', after: ['store', 'parser'], waits: ['parser'], title: 'page: Draw the page', state: 'blocked' }),
  ],
  agents: [
    agent('A', { title: 'store: Write the journal store', state: 'passed', delivery: { turn: 1, status: 'completed', reason: null, commit: '1a2b3c4d5e6f', kept: null, files: ['src/store.mjs'], fileCount: 1, said: 'All tests pass.' }, verdict: { turn: 1, outcome: 'passed', commit: '1a2b3c4d5e6f' } }),
    agent('B', { title: 'parser: Parse what the coordinator answers', state: 'failed', turn: 2,
      delivery: { turn: 2, status: 'cancelled', reason: 'timeout', commit: '9f8e7d6c5b4a', kept: '5566778899aa', files: ['src/parser.mjs', 'test/parser.test.mjs'], fileCount: 14, said: 'The parser accepts an empty answer now. I could not finish the test of the long one.' },
      verdict: { turn: 2, outcome: 'failed', commit: '9f8e7d6c5b4a' } }),
    agent('C', { title: 'Look for what is wrong with the store', checks: 'A' }),
  ],
  messages: [message('m1', { text: 'Split the checkout in modules' }), message('m2', { from: 'coordinator', to: 'A', kind: 'worker-request', text: 'Write the journal store' }),
    message('m3', { from: 'A', to: 'coordinator', kind: 'worker-finished', text: 'completed · 1a2b3c4d · says: All tests pass.' }), message('m4', { from: 'verifier', kind: 'verdict', text: 'A passed 1a2b3c4d' })],
  notes: [message('n1', { from: 'coordinator', to: 'workers', kind: 'decision', text: 'The journal is the only store.' })], ...more });
const activity = [{ id: 'e0', at, kind: 'status', text: '' }, { id: 'e1', at, kind: 'tool', tool: { name: 'tool', target: 'npm test' } }, { id: 'e2', at, kind: 'agent', author: 'codex', text: 'One test fails.' }];

const plain = lines => lines.map(segs => segs.map(s => s.text).join(''));
/** What a terminal of these columns shows inside the frame. */
const show = (maps, view = {}, { columns = 80, height = 22, ...data } = {}) =>
  plain(ensembleScreen({ maps, activity: [], error: '', ...data }, { ...FIRST_VIEW, ...view }, { width: columns - 4, height }).lines);
const text = (...args) => show(...args).join('\n');
/** Presses keys one after another: a letter, or the name that Ink gives to a special one. */
const press = (maps, view, ...keys) => keys.reduce((now, key) => now && ensembleKey(maps, now, key.length === 1 ? key : '', { [key]: true }, 5), view);

test('without ensembles, before the first read and after a failed one it says so', () => {
  assert.match(text([]), /No ensemble is registered here/);
  assert.match(text(null), /Reading the journal/);
  assert.match(text(null, {}, { error: 'The run store is invalid.' }), /Not updated: The run store is invalid\.\n$/);
  assert.match(text([made()], {}, { error: 'locked' }), /Not updated: locked[^]*coordinator/, 'the last good read stays');
  for (const key of ['w', 't', 'm', 'n', 'tab', 'return', 'downArrow', 'end']) assert.deepEqual(press([], FIRST_VIEW, key), FIRST_VIEW, key);
  const nobody = made({ agents: [], tasks: [], messages: [], notes: [] });
  assert.match(text([nobody]), /└─ verifier/);
  for (const board of ['tasks', 'messages', 'notes']) assert.match(text([nobody], { board }), /Nothing yet/);
  assert.equal(press([nobody], FIRST_VIEW, 'return').open, false, 'there is no worker to open');
});

test('the tree says who is there, who waits for whom and who checks whom', () => {
  const lines = show([made()]);
  const all = lines.join('\n');
  assert.match(all, /● Checkout rework +3f2a91bc {2}thinking/);
  assert.match(all, /human {2}Split the checkout[^]*└─ coordinator {2}thinking · 7 turns\n {5}├─ verifier {2}1 passed, 1 not, 1 to check/);
  assert.match(text([made()], {}, { columns: 50 }), /1 passed, 1 not, 1 to check\n/, 'whole in a narrow terminal too');
  assert.match(all, /▸ {4}├─ A {2}passed +store: Write the journal store/);
  assert.match(all, /├─ B {2}failed[^\n]+\n {5}│ {5}turn 2 · builds on store \(A\)/);
  assert.match(all, /├─ C {2}running[^\n]+\n {5}│ {5}checks A/);
  assert.match(all, /└─ · {2}blocked +page: Draw the page\n {11}waits for parser \(B\) · builds on store \(A\)/);
});

test('it fits a narrow terminal, whatever the length of a title', () => {
  const long = made({ name: 'n'.repeat(200), request: 'r'.repeat(900), coordinator: { state: 'needs a person: ' + 'x'.repeat(300), turns: 1234 },
    agents: [agent('A', { title: 'y'.repeat(300), state: 'interrupted', delivery: { turn: 1, status: 'failed', reason: 'z'.repeat(200), commit: null, kept: null, files: ['f'.repeat(180)], fileCount: 1, said: 's'.repeat(1200) } })],
    tasks: [task('t1', { agent: 'A', title: 'y'.repeat(300) }), task('t2', { title: 'long '.repeat(60), state: 'blocked', after: ['a'.repeat(40), 'b'.repeat(40)], waits: ['a'.repeat(40), 'b'.repeat(40)] })],
    messages: [message('m', { from: 'worker', to: 'q'.repeat(40), text: 'word '.repeat(400) })] });
  for (const columns of [120, 80, 50]) {
    for (const view of [{}, { board: 'tasks' }, { board: 'messages' }, { board: 'notes' }, { pick: 's-A', open: true }]) {
      const lines = show([long, made({ id: 'other' })], view, { columns, height: 12, activity: [{ id: 'e', at, kind: 'agent', author: 'codex', text: 'w'.repeat(4000) }] });
      assert.ok(lines.length <= 12, `${lines.length} lines for ${JSON.stringify(view)}`);
      for (const line of lines) assert.ok(line.length <= columns - 4, `${columns}: ${line}`);
    }
  }
  assert.match(text([long], {}, { columns: 50, height: 40 }), new RegExp('waits for[^]*a{30}[^]*b{30}'), 'a title or a width never hides who waits');
  for (const height of [1, 2, 5]) assert.ok(show([long], {}, { columns: 12, height }).length);
});

test('nothing that others wrote can command the terminal, and secrets stay out', () => {
  const evil = '\u001b]52;c;aGk=\u0007\u001b[2J\u009b31m\u0090q\u009c\r\n\t\u0000\u007f\u202eok sk-abcdefgh12345678';
  const poison = value => typeof value === 'string' ? evil + value : Array.isArray(value) ? value.map(poison)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, poison(v)])) : value;
  const map = poison(made({ notes: [message('n1')] }));
  const events = poison(activity.slice(1)).map((event, i) => ({ ...event, at, kind: activity[i + 1].kind }));
  for (const view of [{}, { board: 'tasks' }, { board: 'messages' }, { board: 'notes' }, { pick: map.agents[1].sessionId, open: true }]) {
    const lines = show([map], view, { height: 80, activity: events, error: evil });
    assert.ok(lines.some(line => line.includes('ok')), 'the readable part stays');
    for (const line of lines) assert.doesNotMatch(line, /\p{Cc}|\p{Bidi_C}|sk-abc/u);
  }
});

test('boards show the newest first and follow it, until a person chooses another one', () => {
  const maps = [made({ messages: Array.from({ length: 30 }, (_, i) => message('m' + i)) })];
  const board = press(maps, FIRST_VIEW, 'm');
  const lines = show(maps, board, { height: 11 });
  assert.match(lines[2], /\[messages 1\/30\]/);
  assert.match(lines[3], /^▸ \d\d:\d\d {2}human → coordinator {2}message$/);
  assert.deepEqual([4, 6].map(i => lines[i].trim()), ['message m29', 'message m28']);
  assert.match(show(maps, press(maps, board, 'end'), { height: 11 }).join('\n'), /30\/30[^]*▸[^\n]+\n {4}message m0$/);

  const newer = [made({ messages: [...maps[0].messages, message('m30')] })];
  assert.match(text(newer, board), /▸[^\n]+\n {4}message m30/);
  assert.match(text(newer, press(maps, board, 'downArrow')), /▸[^\n]+\n {4}message m28/, 'what a person reads does not move');
  assert.equal(press(maps, board, 'downArrow', 'upArrow').pick, null);
  assert.equal(press(maps, board, 'pageDown').pick, 'm24');
  assert.match(text(maps, { board: 'tasks' }), /▸ blocked +nobody yet · waits for parser \(B\)[^]*failed +worker B · commit 9f8e7d6c[^]*passed +worker A · commit 1a2b3c4d/);
});

test('keys move, open and leave, and no key does anything else', () => {
  const maps = [made(), made({ id: 'second', name: 'Second' })];
  const opened = press(maps, FIRST_VIEW, 'downArrow', 'return');
  assert.deepEqual(opened, { ...FIRST_VIEW, id: maps[0].id, pick: 's-B', open: true });
  assert.deepEqual(press(maps, { ...opened, scroll: 3 }, 'escape'), { ...opened, open: false });
  assert.equal(press(maps, opened, 'downArrow', 'downArrow', 'upArrow').scroll, 1);
  assert.equal(press(maps, opened, 'end', 'home').scroll, 0);
  for (const key of ['escape', 'q']) assert.equal(press(maps, FIRST_VIEW, key), null);
  assert.equal(ensembleKey(maps, opened, 'e', { ctrl: true }, 5), null);
  assert.equal(press(maps, FIRST_VIEW, 'tab').id, 'second');
  assert.equal(press(maps, FIRST_VIEW, 'tab', 'tab').id, maps[0].id);
  assert.equal(ensembleKey(maps, FIRST_VIEW, '', { tab: true, shift: true }, 5).id, 'second');
  assert.equal(press(maps, FIRST_VIEW, 't', 'return').open, false, 'only a worker has evidence');
  for (const key of ['a', 'x', 'd', 'c', 's', 'y']) assert.equal(press(maps, FIRST_VIEW, key), FIRST_VIEW, key);
  assert.equal(ensembleKey(maps, FIRST_VIEW, 't', { ctrl: true }, 5), FIRST_VIEW);
  const hints = width => plain([ensembleFooterKeys(false, width)])[0];
  assert.match(hints(78), /enter evidence[^]*w workers[^]*t tasks[^]*m messages[^]*n notes/);
  assert.ok(hints(48).length <= 48 && ensembleHint(false, 46).length <= 46);
});

test('the evidence of a worker keeps what the hub saw apart from what the worker says', () => {
  const evidence = (label, options) => text([made()], { pick: 's-' + label, open: true }, options);
  const b = evidence('B', { height: 40, activity });
  for (const part of [/^Worker B of Checkout rework/, /task +parser: Parse what[^\n]*\nthen +Accept an empty answer too/, /state +failed · turn 2/, /delivery +turn 2 · cancelled · timeout · commit 9f8e7d6c/,
    /kept +commit 55667788, work that was left/, /files +14: src\/parser\.mjs, test\/parser\.test\.mjs, …/, /verdict +failed · turn 2 · commit 9f8e7d6c/, /it says +“The parser[^”]+”\n +These are its own words, not a check\./,
    /activity +\d\d:\d\d → npm test\n +\d\d:\d\d codex: One test fails\.$/]) assert.match(b, part);
  const c = evidence('C');
  assert.match(c, /checks +A\. The answer is an opinion, not a verdict\.\ndelivery +none recorded\nactivity +no transcript of this session$/);
  assert.doesNotMatch(c, /it says|undefined|null/);
  const again = made();
  again.agents[1].verdict.turn = 1;
  assert.match(text([again], { pick: 's-B', open: true }), /verdict +failed · turn 1 · commit 9f8e7d6c · before the last/);

  const short = view => ensembleScreen({ maps: [made()], activity, error: '' }, { ...FIRST_VIEW, pick: 's-B', open: true, ...view }, { width: 46, height: 8 });
  const end = short({ scroll: 1e6 });
  assert.match(plain(end.lines).at(-1), /One test fails/);
  assert.equal(plain(short({ scroll: end.scroll }).lines).at(-1), plain(end.lines).at(-1), 'the next key starts from what is on the screen');
});

test('ctrl+e opens the view inside silka ui and esc goes back', async t => {
  const f = fixture(t, { workers: { maxActive: 2 } });
  f.post('Build one part');
  await f.answer({ workers: [{ task: 'Write \u001b]0;owned\u0007limit' }] });
  await f.pass();
  t.mock.timers.reset();
  // The shim notes a turn under its own id. Only the worktree says whose it is.
  const { workspace } = f.running()[0].args;
  const turnId = beginTurn({ workspace, agent: 'opencode', from: 'silka-ensemble', prompt: 'Write limit' }).id;
  createTurnLog({ turnId, workspace, agent: 'opencode', author: 'silka-ensemble', prompt: 'Write limit', listSessions: async () => [] }).tool({ name: 'bash', target: 'npm test' });
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 30, isTTY: true });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} });
  let written = '';
  stdout.on('data', chunk => { written += chunk; });
  const calls = [];
  const client = new Proxy({}, { get: (_, name) => async () => { calls.push(name); return []; } });
  const app = render(React.createElement(App, { client, port: 1, agents: [] }), { stdout, stdin, debug: true, exitOnCtrlC: false, patchConsole: false });
  t.after(() => app.unmount());
  const until = async pattern => {
    const stop = Date.now() + 8000;
    while (!pattern.test(written)) {
      assert.ok(Date.now() < stop, `${pattern} in ${written.slice(-3000)}`);
      await new Promise(resolve => { setTimeout(resolve, 20); });
    }
    written = '';
  };
  await until(/no sessions/);
  stdin.write('\u0005');
  await until(/● Workers[^]*A {2}running +Write limit/);
  stdin.write('\r');
  await until(/Worker A of Workers[^]*delivery +none recorded[^]*→ npm test/);
  stdin.write('q');
  await until(/\[workers 1\]/);
  stdin.write('q');
  await until(/tab switch/);
  assert.deepEqual([...new Set(calls)], ['listSessions'], 'the hub is asked for nothing else');
});

// What a person sees of an ensemble. The journal, worktrees and checks are real; only Rack is simulated.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ensemblePage, ensemblesCli, ensembleText } from '../src/silka/ensemble-page.mjs';
import { tone } from '../src/silka/runs/ensemble-map.mjs';
import { bad, fixture, good } from './worker-fixture.mjs';

/** Two rounds of work: one part passes, another fails and is corrected, a third has not started. */
async function busy(t) {
  const f = fixture(t, { workers: { maxActive: 2 } });
  f.post('Build <b>three</b> parts');
  await f.answer({ note: 'I divided it in three.', workers: [{ task: 'Write limit\nwith details' }, { task: 'Write <script>alert(1)</script>' }, { task: 'Write the page' }] });
  const [a, b] = f.running();
  const [one, two] = [f.deliver(a, good), f.deliver(b, bad, 'done, "all" good')];
  await f.pass();
  await f.answer({ submit: [one, two] });
  assert.equal((await f.verify(a, one)).outcome, 'passed');
  assert.equal((await f.verify(b, two)).outcome, 'failed');
  return { f, a, b, one, two };
}

test('an ensemble at work', async t => {
  const { f, a, b, one, two } = await busy(t);
  await f.pass();
  const maps = f.auth.runs.ensembleMaps();
  const [map] = maps;

  await t.test('shows each agent, task and message with what the hub saw', () => {
    assert.deepEqual(map.agents.map(x => [x.label, x.sessionId, x.title, x.state]), [['A', a.id, 'Write limit', 'passed'],
      ['B', b.id, 'Write <script>alert(1)</script>', 'failed'], ['C', f.running()[0].id, 'Write the page', 'running']]);
    assert.deepEqual(map.tasks.map(x => [x.agent, x.state]), [['A', 'passed'], ['B', 'failed'], ['C', 'running']]);
    assert.deepEqual(map.checks, { passed: 1, other: 1, pending: 0 });
    assert.deepEqual(map.notes.map(n => [n.from, n.to, n.text]), [['coordinator', 'human', 'I divided it in three.']]);
    const said = map.messages.map(m => `${m.from}>${m.to} ${m.kind}`);
    for (const line of ['human>coordinator message', 'coordinator>A worker-request', 'B>coordinator worker-finished', 'coordinator>verifier verification-request', 'verifier>coordinator verdict']) {
      assert.ok(said.includes(line), line + ' in ' + said);
    }
    assert.ok(map.messages.some(m => m.kind === 'verdict' && m.text === 'A passed ' + one.slice(0, 8)));
    assert.ok(map.messages.some(m => m.kind === 'verdict' && m.text.startsWith(`B failed ${two.slice(0, 8)} · limit: `)), 'a failure says which test');
    assert.ok(map.messages.some(m => m.kind === 'worker-finished' && m.text.includes('says: done')), 'the words of a worker are shown as its words');
  });

  await t.test('keeps the last delivery and verdict of each worker, and none for one that has not delivered', () => {
    assert.deepEqual(map.agents[1].delivery, { turn: 1, status: 'completed', reason: null, commit: two, kept: null, files: ['feature.mjs'], fileCount: 1, said: 'done, "all" good' });
    assert.deepEqual(map.agents.map(x => x.verdict), [{ turn: 1, outcome: 'passed', commit: one, why: null },
      { turn: 1, outcome: 'failed', commit: two, why: 'limit: Expected values to be strictly equal: -1 !== 0' }, null]);
    assert.equal(map.agents[2].delivery, null);
  });

  await t.test('the page draws all of it, without scripts, links or markup of others', () => {
    const page = ensemblePage(maps, { refreshMs: 5000 });
    if (process.env.SILKA_MAP_OUT) fs.writeFileSync(process.env.SILKA_MAP_OUT, page);
    assert.equal(page, ensemblePage(maps, { refreshMs: 5000 }));
    assert.doesNotMatch(page, /<script|<b>three|https?:|<link|url\((?!#)/);
    for (const text of ['Agent A', 'Agent C', 'Task board', 'Message board', 'Notes board', '&lt;script&gt;', 'http-equiv="refresh" content="5"']) assert.ok(page.includes(text), text);
    assert.equal(page.match(/<g class="node/g).length, 6, 'a person, the coordinator, the verifier and three agents');
    assert.match(ensembleText(maps), /├─ B {2}failed/);
    assert.match(ensemblePage([]), /No ensemble/);
    assert.deepEqual(['running', 'passed', 'failed', 'delivered', 'waiting', 'timeout'].map(tone), ['moving', 'good', 'bad', 'pending', 'quiet', 'bad']);
  });

  await t.test('many agents stay inside the drawing', () => {
    const agents = Array.from({ length: 60 }, (_, i) => ({ label: 'A' + i, sessionId: String(i), state: 'running', turn: 1, title: 'x'.repeat(300), asked: true }));
    const page = ensemblePage([{ ...map, agents }]);
    const [, height] = /viewBox="0 0 1040 (\d+)"/.exec(page);
    const boxes = [...page.matchAll(/<rect x="([\d.]+)" y="([\d.]+)" width="(\d+)" height="(\d+)"/g)].map(m => m.slice(1).map(Number));
    assert.equal(boxes.length, 43);
    assert.ok(boxes.every(([x, y, w, h]) => x >= 0 && x + w <= 1040 && y + h <= Number(height)));
  });

  await t.test('the command reads the journal of this computer, and looking creates nothing', async () => {
    const printed = [];
    const print = line => printed.push(line);
    await ensemblesCli([], { print });
    await ensemblesCli(['--json'], { print });
    assert.match(printed[0], /^Workers/);
    assert.equal(JSON.parse(printed[1])[0].agents[0].sessionId, a.id);
    const stop = new AbortController();
    const served = ensemblesCli(['serve'], { print, signal: stop.signal });
    while (printed.length < 3) await new Promise(resolve => { setImmediate(resolve); });
    const [url] = /http:\/\/127\.0\.0\.1:\d+/.exec(printed[2]);
    assert.match(await (await fetch(url)).text(), /Agent A/);
    assert.equal((await fetch(url, { method: 'POST' })).status, 405);
    stop.abort();
    await served;
    for (const args of [['--jso'], ['--html'], ['serve', '--json'], ['--json', '--html', 'x']]) await assert.rejects(ensemblesCli(args), /Usage/);
    const empty = path.join(f.dir, 'nothing');
    const cli = fileURLToPath(new URL('../src/silka/cli.mjs', import.meta.url));
    assert.match(execFileSync(process.execPath, [cli, 'ensembles'], { encoding: 'utf8', windowsHide: true, env: { ...process.env, SILKA_CONFIG_DIR: empty } }), /No ensemble/);
    assert.equal(fs.existsSync(empty), false);
  });

  await t.test('a correction keeps the agent and closes the task before it', async () => {
    await f.answer({ workers: [{ task: 'Fix the lower limit', session: b.id }] });
    const now = f.auth.runs.ensembleMaps()[0];
    // C is still at work, so two run at once and the correction starts too.
    assert.deepEqual(now.tasks.filter(x => x.agent === 'B').map(x => [x.title, x.state]), [['Write <script>alert(1)</script>', 'continued'], ['Fix the lower limit', 'running']]);
    assert.deepEqual([now.agents[1].turn, now.agents[1].title], [2, 'Write <script>alert(1)</script>']);
    assert.deepEqual([now.agents[1].verdict.turn, now.agents[1].delivery.turn], [1, 1], 'what is known is still about the first turn');
  });
});

test('says why nothing advances', async t => {
  const f = fixture(t);
  const state = () => f.auth.runs.ensembleMaps()[0].coordinator.state;
  assert.equal(state(), 'idle');
  f.post('work');
  await f.pass();
  assert.equal(state(), 'thinking');
  f.auth.runs.wakes.pause(f.row, f.row.id, true);
  assert.equal(state(), 'paused');
});

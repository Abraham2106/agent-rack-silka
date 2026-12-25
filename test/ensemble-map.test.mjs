// What a person sees of an ensemble. The journal, worktrees and checks are real; only Rack is simulated.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ensembleServer, ensemblesCli, ensembleText } from '../src/silka/ensemble-page.mjs';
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

  await t.test('the page is always the same file, and only its data is new', async () => {
    assert.match(ensembleText(maps), /├─ B {2}failed/);
    assert.deepEqual(['running', 'passed', 'failed', 'delivered', 'waiting', 'timeout'].map(tone), ['moving', 'good', 'bad', 'pending', 'quiet', 'bad']);
    const server = ensembleServer({ maps: () => maps });
    const url = await server.listen();
    try {
      const get = async (where, options) => { const answer = await fetch(new URL(where, url), options); return { status: answer.status, policy: answer.headers.get('content-security-policy'), text: await answer.text() }; };
      const folder = new URL('../src/silka/page/', import.meta.url);
      for (const name of fs.readdirSync(folder)) {
        const file = fs.readFileSync(new URL(name, folder), 'utf8');
        const served = await get(name === 'index.html' ? '/' : '/' + name);
        assert.equal(served.text, file, name + ' is served as it is');
        assert.match(served.policy, /^default-src 'none'; script-src 'self'/);
        assert.doesNotMatch(file.replaceAll('http://www.w3.org/2000/svg', ''), /https?:|innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/, name);
      }
      const first = JSON.parse((await get('/state')).text);
      const { run, ensembles } = first.data;
      assert.deepEqual(ensembles, [{ id: map.id, name: 'Workers' }]);
      assert.deepEqual(run.parts.map(p => p.attempts.map(x => [x.state, x.outcome, x.commit])), [[['passed', 'passed', one]], [['failed', 'failed', two]], [['running', null, null]]]);
      assert.ok(run.parts[1].key.includes('<script>'), 'the page puts it in as text');
      assert.ok(run.parts[0].attempts[0].startedAt <= run.parts[0].attempts[0].endedAt);
      assert.deepEqual([run.endedAt, run.commit], [null, null], 'one still works');
      assert.deepEqual(run.feed.filter(m => m.kind === 'worker-finished').map(m => [m.part, m.to]), run.parts.slice(0, 2).map(p => [p.key, 'coordinator']));
      assert.deepEqual(run.feed.filter(m => m.kind === 'verdict').map(m => m.outcome), ['passed', 'failed']);
      const again = JSON.parse((await get('/state?tag=' + first.tag)).text);
      assert.deepEqual([again.same, again.data], [true, undefined], 'nothing is sent twice');

      assert.match((await get('/code?commit=' + one)).text, /\+.*limit/);
      for (const commit of [f.git(a.args.workspace, 'rev-parse', one + '~1'), '--help', '']) assert.equal((await get('/code?commit=' + encodeURIComponent(commit))).status, 404, 'only what it delivered');
      for (const where of ['/../ensemble-page.mjs', '/%2e%2e/cli.mjs', '/toString', '/page']) assert.equal((await get(where)).status, 404);
      assert.equal((await get('/', { method: 'POST' })).status, 405);
      const { port } = new URL(url);
      const other = await new Promise((resolve, reject) => { http.get({ host: '127.0.0.1', port, path: '/state', headers: { host: 'example.com' } }, answer => { answer.resume(); resolve(answer.statusCode); }).on('error', reject); });
      assert.equal(other, 403, 'not under the name of another site');
    } finally { await server.close(); }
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
    assert.equal((await (await fetch(url + '/state')).json()).data.run.id, map.id);
    stop.abort();
    await served;
    for (const args of [['--jso'], ['--html', 'x'], ['serve', '--json'], ['serve', '--port', 'x'], ['--json', 'x']]) await assert.rejects(ensemblesCli(args), /Usage/);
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

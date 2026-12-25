// Ensembles that ask for ensembles (ADR-0039). Rack is simulated; see worker-fixture.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { startCheck } from '../src/silka/ensemble-checks.mjs';
import { reportChildren, startChildren } from '../src/silka/ensemble-children.mjs';
import { wakeOnce } from '../src/silka/ensemble-supervisor.mjs';
import { reportWorkers, startWorkers } from '../src/silka/ensemble-workers.mjs';
import { verifySession } from '../src/silka/verifier.mjs';
import { bad, fixture, write } from './worker-fixture.mjs';

const parts = { 'a.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { a } from './a.mjs';\ntest('a', () => assert.equal(a, 1));\n",
  'b.test.mjs': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { b } from './b.mjs';\ntest('b', () => assert.equal(b, 2));\n" };
const goodA = { 'a.mjs': 'export const a = 1;\n' }, goodB = { 'b.mjs': 'export const b = 2;\n' };

/** The tree of a hub: every ensemble with a grant takes its steps, as its supervisor does. */
function tree(t, { generations = 1, maxActive = 6, spec = {} } = {}) {
  const tests = Object.keys(parts).map(file => ({ file, needs: [file.replace('.test', '')] }));
  const f = fixture(t, { max: 50, spec, coordinator: { persist: true, children: { generations } }, workers: { maxActive, check: { tests } },
    before({ root, git }) {
      for (const [name, text] of Object.entries(parts)) write(path.join(root, name), text);
      git(root, 'add', '.');
      git(root, 'commit', '-qm', 'parts');
      const file = path.join(process.env.SILKA_CONFIG_DIR, 'delegation/shared/projects.json');
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      data.projects[0].baseCommit = git(root, 'rev-parse', 'HEAD');
      write(file, data);
    } });
  const rowOf = grant => f.auth.ensemble(grant);
  const at = name => f.auth.grants.find(g => name === 'root' ? !g.parentId : rowOf(g).name.endsWith(' · ' + name));
  return Object.assign(f, { at, rowOf,
    async round(boundary = () => {}) {
      for (const grant of [...f.auth.grants]) for (const step of [reportWorkers, reportChildren, wakeOnce, startChildren, startWorkers]) await step(f.ctx, f.auth, grant, boundary);
    },
    of: name => f.auth.runs.wakes.workers.view(rowOf(at(name))),
    said: (name, kind) => f.auth.runs.inbox({ runId: rowOf(at(name)).rootRunId, limit: 100 }).items.filter(e => e.kind === kind),
    /** Answers the wake in progress of one ensemble. */
    async say(name, decision) {
      await f.round();
      const { active } = f.of(name);
      const { prompt } = f.launches.findLast(a => a.operation === active.operation);
      Object.assign(f.sessions.get(active.sessionId), { status: 'completed', live: false, result: { exitCode: 0 }, summary: JSON.stringify({ epoch: active.epoch, context: 'noted', ...decision }) });
      for (let i = 0; i < 3; i++) await f.round();
      return { prompt, ...JSON.parse(prompt.split('\n').find(line => line.startsWith('{"epoch":'))) };
    },
    writing: name => f.running().filter(s => Object.values(JSON.parse(fs.readFileSync(path.join(f.shared, at(name).project + '.json'), 'utf8')).entries).some(e => e.sessionId === s.id)),
    async check(name) {
      const grant = at(name);
      await startCheck(f.auth, grant, args => verifySession(f.shared, [args[0], args[1], args[2], ...args.slice(3).filter(a => a.endsWith('.test.mjs'))], async id => f.sessions.get(id).getInfo()));
      for (let i = 0; i < 3; i++) await f.round();
    } });
}
const ask = (name, extra = {}) => ({ name, purpose: 'Make ' + name, turns: 6, agents: 2, tests: [name + '.test.mjs'], ...extra });

test('a child gets the whole request and a part of its parent, and its checked commit comes back', async t => {
  const f = tree(t);
  f.post('build a and b');
  const first = await f.say('root', { ensembles: [ask('a')], workers: [{ name: 'join', task: 'join', after: ['a'] }] });
  assert.deepEqual(first.workers.ensembles, { turns: 18, agents: 6, tests: ['a.test.mjs', 'b.test.mjs'] });
  assert.match(first.prompt, /child ensembles/);
  assert.doesNotMatch(first.prompt, /shadow mode/);
  const own = f.at('a'), row = f.rowOf(own);
  assert.equal(row.parentId, f.row.id);
  assert.equal(row.generation, 1);
  assert.deepEqual([row.charter.originalRequest, row.charter.requestHash, row.charter.purpose, row.charter.limits], [f.row.charter.originalRequest, f.row.charter.requestHash, 'Make a', 'local']);
  assert.deepEqual([own.maxTurns, own.expiresAt, own.mode, own.coordinator.workers.maxActive, own.coordinator.children], [6, f.at('root').expiresAt, 'workspace-write', 2, undefined]);
  assert.deepEqual(own.coordinator.workers.check.tests.map(c => c.file), ['a.test.mjs']);
  const { budget } = f.auth.guard;
  assert.equal(budget(f.at('root')).remaining, 20 - 1 - 6, 'nobody else can spend the part of the child');

  const child = await f.say('a', { workers: [{ task: 'write a' }] });
  assert.equal(child.workers.ensembles, undefined, 'one generation');
  const commit = f.deliver(f.writing('a')[0], goodA);
  await f.round();
  await f.check('a');
  assert.equal(f.of('a').reached, commit);
  assert.equal(f.of('a').closed, undefined, 'its coordinator may still correct it');
  await f.say('a', { note: 'I read it' });
  await f.round();
  assert.match(f.auth.runs.wakes.state(row), /^ended: completed/);
  assert.equal(f.of('root').reached, undefined, 'it passed only one of the two checks');
  assert.equal(budget(f.at('root')).remaining, 20 - budget(f.at('root')).tree[0].turns, 'what it did not spend is back');
  assert.match(f.running()[0].args.prompt, new RegExp('git merge --no-edit ' + commit), 'the task that waited for it started');
  const news = await f.say('root', { note: 'seen' });
  assert.deepEqual(news.messages.map(m => m.kind), ['worker-finished', 'verdict']);
  assert.equal(f.said('root', 'worker-finished').length, 1);
});

for (const point of ['child-prepared', 'child-started', 'child-reported', 'prepared', 'reserved', 'dispatched', 'worker-launched']) {
  test('a hub that dies at ' + point + ' neither repeats nor loses a child', async t => {
    const f = tree(t);
    const die = at => { if (at === point) throw Error('killed'); };
    f.post('build a');
    await f.round();
    const { active } = f.of('root');
    Object.assign(f.sessions.get(active.sessionId), { status: 'completed', live: false, result: { exitCode: 0 }, summary: JSON.stringify({ epoch: active.epoch, context: 'x', ensembles: [ask('a')] }) });
    for (let i = 0; i < 4; i++) await f.round(die).catch(() => {});
    if (point === 'child-reported') f.auth.runs.wakes.children.close(f.row, f.at('a').id, 'closed by its parent');
    for (let i = 0; i < 2; i++) await f.round(die).catch(() => {});
    f.restart();
    for (let i = 0; i < 5; i++) { await f.round(); t.mock.timers.tick(3000); }
    const { ensembles } = f.auth.runs.peek();
    assert.equal(Object.keys(ensembles).length, 2);
    assert.equal(Object.values(f.of('root').workers).filter(w => w.agents).length, 1);
    const { projects } = JSON.parse(fs.readFileSync(path.join(f.shared, 'projects.json'), 'utf8'));
    assert.equal(projects.length, 2);
    const { turns } = f.auth.guard.budget(f.at('root')).tree[0];
    assert.equal(turns, f.launches.length, 'every turn was charged once');
    if (point === 'child-reported') assert.equal(f.said('root', 'worker-finished').length, 1);
    else assert.ok(f.of('a').active?.sessionId);
  });
}

test('a child cannot get more than its parent has, and the tree never spends more', async t => {
  const f = tree(t, { spec: { maxTurns: 10 } });
  f.post('build');
  await f.say('root', { ensembles: [ask('a', { turns: 9 })] });
  assert.match(f.of('root').rejected, /more than workers\.ensembles offers: 8 turns and 6 agents/);
  t.mock.timers.tick(5000);
  await f.say('root', { ensembles: [ask('a', { turns: 3 }), ask('b', { turns: 3 })] });
  // Each one spends all it has without reaching anything.
  for (const name of ['a', 'b']) {
    await f.say(name, { workers: [{ task: 'write ' + name }] });
    f.deliver(f.writing(name)[0], bad);
    await f.round();
    await f.say(name, { note: 'stuck' });
  }
  await f.round();
  const ended = f.said('root', 'worker-finished').map(f.delivery);
  assert.deepEqual(ended.map(e => [e.ensemble, e.status, e.turnsUsed]), [['a', 'stopped', 3], ['b', 'stopped', 3]]);
  assert.equal(ended[0].commits.length, 1, 'what it left is named');
  for (let i = 0; i < 5; i++) { await f.round(); t.mock.timers.tick(3600000); }
  assert.ok(f.auth.guard.budget(f.at('root')).tree[0].turns <= 10);
});

test('a parent tells, pauses, resumes and closes a child, and the operator stops the whole tree', async t => {
  const f = tree(t);
  f.post('build');
  await f.say('root', { ensembles: [ask('a'), ask('b')] });
  await f.say('a', { workers: [{ task: 'write a' }] });
  f.post('news');
  await f.say('root', { ensembles: [{ name: 'a', do: 'tell', text: 'use 1' }, { name: 'b', do: 'pause' }] });
  assert.equal(f.said('a', 'note').at(-1).text, 'use 1');
  assert.equal(f.auth.runs.wakes.halted(f.rowOf(f.at('b'))), true);
  assert.equal(f.of('b').active, undefined);
  // The pause of the operator is another one.
  const key = fs.readFileSync(path.join(process.env.SILKA_CONFIG_DIR, 'authority', f.row.id + '.key'), 'utf8');
  const tool = name => f.ctx.toolMap.get(name).handler({ credential: key, project: f.row.projectSessionId });
  await tool('silka_internal_cancel');
  assert.equal(f.running().length, 0);
  for (const name of ['root', 'a', 'b']) assert.equal(f.auth.runs.wakes.halted(f.rowOf(f.at(name))), true);
  await tool('silka_internal_resume');
  assert.equal(f.auth.runs.wakes.halted(f.rowOf(f.at('a'))), false);
  assert.equal(f.auth.runs.wakes.halted(f.rowOf(f.at('b'))), true);
  f.post('more');
  t.mock.timers.tick(5000);
  await f.say('root', { ensembles: [{ name: 'b', do: 'resume' }, { name: 'a', do: 'close' }] });
  assert.equal(f.auth.runs.wakes.halted(f.rowOf(f.at('b'))), false);
  assert.equal(f.of('a').closed, 'closed by its parent');
  assert.equal(f.delivery(f.said('root', 'worker-finished').at(-1)).reason, 'closed by its parent');
});

test('three levels work, and no deeper than the grant says', async t => {
  const f = tree(t, { generations: 2 });
  f.post('build');
  await f.say('root', { ensembles: [ask('a', { turns: 12, agents: 4 })] });
  const middle = await f.say('a', { ensembles: [ask('deep', { tests: ['a.test.mjs'] })] });
  assert.equal(middle.workers.ensembles.turns, 10);
  const deep = await f.say('deep', { workers: [{ task: 'write a' }] });
  assert.equal(deep.workers.ensembles, undefined);
  assert.equal(f.rowOf(f.at('deep')).generation, 2);
  const commit = f.deliver(f.writing('deep')[0], goodA);
  await f.round();
  await f.check('deep');
  await f.say('deep', { note: 'I read it' });
  await f.round();
  await f.round();
  assert.equal(f.of('a').reached, commit, 'its only check passed one level below');
  await f.say('a', { note: 'so did I' });
  await f.round();
  assert.equal(f.of('root').workers[f.at('a').id].judged, commit);
  assert.equal(f.auth.guard.budget(f.at('root')).tree[0].turns, f.launches.length);
});

test('a child that covers every check is the goal of its parent', async t => {
  const f = tree(t);
  f.post('build');
  await f.say('root', { ensembles: [ask('all', { tests: undefined })] });
  await f.say('all', { workers: [{ task: 'write both' }] });
  const commit = f.deliver(f.writing('all')[0], { ...goodA, ...goodB });
  await f.round();
  await f.check('all');
  await f.say('all', { note: 'I read it' });
  await f.round();
  assert.equal(f.of('root').reached, commit);
  assert.equal(f.said('root', 'goal-reached').length, 1);
});

test('without the permission nobody can ask, and the permission needs checks', async t => {
  const f = fixture(t);
  f.post('work');
  await f.settle({ ensembles: [ask('a')] });
  await f.pass();
  assert.equal(f.state().rejected, 'unknown field "ensembles"');
  t.mock.timers.reset();
  assert.throws(() => fixture(t, { coordinator: { children: { generations: 1 } } }), /needs generations/);
});

// Point 6 of the plan: to reuse the id of a discarded task gave a cryptic E_CONFLICT.
import assert from 'node:assert/strict';
import { parseArgs } from '../src/silka/commands.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isSilkaError } from '../src/silka/codemode/errors.mjs';
import { gitRun } from '../src/silka/tasks/git.mjs';
import { createTaskManager } from '../src/silka/tasks/manager.mjs';
import { STATES } from '../src/silka/tasks/states.mjs';

function initTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-ids-'));
  gitRun(dir, ['init', '-b', 'main']);
  gitRun(dir, ['config', 'user.email', 't@example.com']);
  gitRun(dir, ['config', 'user.name', 'test']);
  fs.writeFileSync(path.join(dir, 'README.md'), 'base\n');
  gitRun(dir, ['add', 'README.md']);
  gitRun(dir, ['commit', '-m', 'base']);
  return dir;
}

const spec = (id) => ({ id, title: id, scope: 'x', deliver: 'x', verify: 'node -e "0"' });

test('id of a discarded task: clear message with output', async () => {
  const repo = initTempRepo();
  const mgr = createTaskManager(repo);
  await mgr.launch([spec('tk-dup')]);
  mgr.requestDiscard('tk-dup');
  await assert.rejects(mgr.launch([spec('tk-dup')]), (err) => {
    assert.ok(isSilkaError(err));
    assert.equal(err.code, 'E_CONFLICT');
    assert.match(err.message, /discarded task/);
    assert.match(err.message, /tk-dup-2/);
    assert.match(err.message, /--replace-discarded/);
    return true;
  });
});

test('id of a living task: it says its state and that it cannot be replaced', async () => {
  const repo = initTempRepo();
  const mgr = createTaskManager(repo);
  await mgr.launch([spec('tk-viva')]);
  await assert.rejects(mgr.launch([spec('tk-viva')], { replaceDiscarded: true }), (err) => /A task tk-viva already exists \(state: trabajando\)/.test(err.message));
});

test('the same id twice in a plan is rejected with reason', async () => {
  const repo = initTempRepo();
  const mgr = createTaskManager(repo);
  await assert.rejects(mgr.launch([spec('tk-r'), spec('tk-r')]), (err) => /repeats the tk-r id/.test(err.message));
});

test('replaceDiscarded: Relays with the same id and preserves the old renowned', async () => {
  const repo = initTempRepo();
  const mgr = createTaskManager(repo);
  await mgr.launch([spec('tk-re')]);
  mgr.requestDiscard('tk-re');
  const [launched] = await mgr.launch([spec('tk-re')], { replaceDiscarded: true });
  assert.equal(launched.id, 'tk-re');
  assert.equal(launched.state, STATES.WORKING);
  assert.ok(fs.existsSync(launched.worktreePath));
  const old = mgr.list().find((t) => t.id === 'tk-re~reemplazada-1');
  assert.equal(old.state, STATES.DISCARDED);
  assert.equal(old.replacedBy, 'tk-re');
  // A second time: the previous one is like -2.
  mgr.requestDiscard('tk-re');
  await mgr.launch([spec('tk-re')], { replaceDiscarded: true });
  assert.ok(mgr.list().some((t) => t.id === 'tk-re~reemplazada-2'));
});


test('the English replacement flag and its legacy alias opt in identically', () => {
  assert.equal(parseArgs(['--replace-discarded']).flags.replaceDiscarded, true);
  assert.equal(parseArgs(['--reemplazar']).flags.replaceDiscarded, true);
});

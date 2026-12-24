// What the hub prepares for a Codex worker. The sandbox itself is Codex's: here a preload denies the
// journal and Git to a real `silka post`, as the sandbox does. Only a run with Codex shows the rest.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { answerWorkers } from '../src/silka/ensemble-workers.mjs';
import { BROWSER, browserLauncher, workerArgs, workerEnv } from '../src/silka/worker-environment.mjs';
import { answerMail, askHub, MAILBOX, mailbox } from '../src/silka/worker-mail.mjs';
import { fixture } from './worker-fixture.mjs';

const cli = path.resolve(import.meta.dirname, '../src/silka/cli.mjs');
const denied = 'data:text/javascript,' + encodeURIComponent(`import fs from 'node:fs'; const write = fs.writeFileSync;
  fs.writeFileSync = (file, ...rest) => { if (String(file).includes('persistent-runs')) throw Object.assign(Error('denied'), { code: 'EPERM' }); return write(file, ...rest); };
  process.env.PATH = '';`);

/** Runs a command in the worktree of this worker without access to the journal, while the hub goes on. */
async function boxed(f, session, ...argv) {
  const child = spawn(process.execPath, ['--import', denied, cli, ...argv], { cwd: session.args.workspace, windowsHide: true,
    env: { ...process.env, [MAILBOX]: session.controller.agentConfig.env[MAILBOX] } });
  const out = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr']) child[name].on('data', data => { out[name] += data; });
  let status;
  child.on('close', code => { status = code; });
  while (status === undefined) {
    await answerWorkers(f.ctx, f.auth, f.grant);
    await delay(20);
  }
  return { status, ...out };
}

test('a worker that cannot touch the journal talks through its mailbox, under its own name', async t => {
  const f = fixture(t, { spec: { agent: 'codex', allowCodexCommits: true }, workers: { maxActive: 2 } });
  f.post('build it');
  await f.answer({ decide: 'Dates are UTC.', workers: [{ name: 'api', task: 'Write the api' }, { name: 'web', task: 'Write the web' }] });
  const [api, web] = f.running();
  const said = await boxed(f, api, 'post', 'question', 'Who writes index.html?', '--to', 'web');
  assert.equal(said.status, 0, said.stderr);
  const [question] = f.events('question');
  assert.deepEqual([question.eventId, question.text, question.to], [JSON.parse(said.stdout).eventId, 'Who writes index.html?', 'web']);

  const box = JSON.parse((await boxed(f, web, 'inbox')).stdout);
  assert.deepEqual([box.you, box.items.map(m => [m.from, m.text])], [['web'], [['coordinator', 'Dates are UTC.'], ['api', 'Who writes index.html?']]]);
  assert.equal(JSON.parse((await boxed(f, web, 'inbox', '--wait', box.items[0].id)).stdout).news, 1);
  assert.deepEqual(JSON.parse((await boxed(f, web, 'open', 'charter')).stdout).id, f.row.id);

  const long = await boxed(f, api, 'post', 'note', 'x'.repeat(1001));
  assert.deepEqual([long.status, /has 1001 characters and 1000 is the most/.test(long.stderr)], [1, true]);
  assert.equal(f.events('note').length, 0);
  assert.deepEqual(fs.readdirSync(mailbox(path.basename(api.args.workspace))), [], 'nothing stays');
  const refused = await boxed(f, api, 'submit', 'key', 'a'.repeat(40));
  assert.match(refused.stderr, /read-only, except for post and inbox/);
});

test('what a mailbox holds is data, and a hub that is gone does not hold the worker', t => {
  const f = fixture(t);
  const box = path.join(f.dir, 'box');
  fs.mkdirSync(box);
  const id = n => `00000000-0000-4000-8000-00000000000${n}`;
  const asked = [];
  const answer = argv => { asked.push(argv); if (argv[0] === 'boom') throw Error('C:/private/path'); return { ok: true }; };
  const reply = n => JSON.parse(fs.readFileSync(path.join(box, id(n) + '.reply'), 'utf8'));
  fs.writeFileSync(path.join(box, id(1) + '.ask'), '["post","note","x"]');
  fs.writeFileSync(path.join(box, id(2) + '.ask'), '{"argv":["post"]}');
  fs.writeFileSync(path.join(box, id(3) + '.ask'), JSON.stringify(['x'.repeat(20000)]));
  fs.writeFileSync(path.join(box, id(4) + '.ask'), '["boom"]');
  fs.writeFileSync(path.join(box, 'other.ask'), '["post"]');
  answerMail(box, answer);
  assert.deepEqual(asked, [['post', 'note', 'x'], ['boom']]);
  assert.deepEqual(reply(1), { value: { ok: true } });
  for (const n of [2, 3, 4]) assert.deepEqual(reply(n), { error: 'The hub could not do this. Put what you wanted to say in your final answer.' });
  answerMail(box, answer);
  assert.equal(asked.length, 2, 'each message is taken once');
  answerMail(path.join(f.dir, 'none'), answer);
  assert.throws(() => askHub(box, ['inbox'], 150), /did not answer/);
  assert.equal(fs.readdirSync(box).filter(name => name.endsWith('.ask')).length, 1, 'only the file that is no message');
});

test('the environment has the browser under common names and the ones of the project, and keeps what the operator set', () => {
  assert.deepEqual(workerEnv({ MY_BROWSER: BROWSER, CHROME_BIN: 'mine', A: 'b' }, { browser: 'c:/chrome.exe', box: 'c:/box' }), { SILKA_MAILBOX: 'c:/box', SILKA_CODEX_ESCALATION: '0', MY_BROWSER: 'c:/chrome.exe',
    CHROME_BIN: 'mine', A: 'b', CHROME_PATH: 'c:/chrome.exe', PUPPETEER_EXECUTABLE_PATH: 'c:/chrome.exe' });
  assert.deepEqual(workerEnv({ MY_BROWSER: BROWSER, SILKA_CODEX_ESCALATION: '1' }, {}), { SILKA_CODEX_ESCALATION: '1' });
});

test('Codex looks for its desktop app in an empty folder, and the commands of the worker get the true one', () => {
  const local = 'c:/empty';
  assert.equal(workerEnv({}, { local }).LOCALAPPDATA, local);
  assert.equal(workerEnv({ LOCALAPPDATA: 'c:\\mine' }, { local }).LOCALAPPDATA, 'c:\\mine');
  assert.deepEqual(workerArgs({ LOCALAPPDATA: 'c:\\mine' }, { local }), ['-c', 'shell_environment_policy.set.LOCALAPPDATA="c:\\\\mine"']);
  assert.deepEqual([workerEnv({}, {}).LOCALAPPDATA, workerArgs({ LOCALAPPDATA: 'x' }, {})], [undefined, []], 'elsewhere nothing changes');
});

test('the launcher adds one option, passes the rest as it came, ends with the same code and leaves nothing running', { skip: process.platform !== 'win32' }, async t => {
  fixture(t);
  // Node stands for the browser: it refuses the option that the launcher adds, by its name.
  const refused = spawnSync(browserLauncher(process.execPath), ['-e', '1'], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  assert.deepEqual([refused.status, /bad option: --no-sandbox/.test(refused.stderr)], [9, true]);
  const shell = browserLauncher(process.env.ComSpec);
  const passed = spawnSync(shell, ['/d /c echo "a b" --x="y z"& exit 7'], { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, timeout: 20000 });
  assert.deepEqual([passed.status, passed.stdout.trim()], [7, '"a b" --x="y z"']);
  const child = spawn(shell, [`/d /c ""${process.execPath}" -e "console.log(process.pid);setInterval(()=>{},1000)""`], { windowsHide: true, windowsVerbatimArguments: true });
  const pid = await new Promise((resolve, reject) => { child.stdout.on('data', data => resolve(Number(String(data)))); child.on('close', () => reject(Error('it ended'))); });
  child.kill();
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let i = 0; i < 100 && alive(); i++) await delay(50);
  assert.equal(alive(), false);
});

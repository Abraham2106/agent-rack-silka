// Stands in for Codex to rehearse the other programs of this folder: `bench/long.mjs --simulated yes`, and the rest with BENCH_CODEX=<this file>.
// No model, no quota. It says nothing about how well agents work, only that a run gets to its end. It copies the reference solution of the
// task, merges the commits it is told of, or makes a commit that solves nothing. BENCH_SECONDS is how long it works.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const say = event => console.log(JSON.stringify(event)), git = (...args) => execFileSync('git', args, { encoding: 'utf8', windowsHide: true }).trim();
const SECONDS = Number(process.env.BENCH_SECONDS ?? 25), at = process.argv.indexOf('resume'), thread = at > 0 ? process.argv.slice(at + 1).find(a => a.startsWith('simulated-')) : undefined;
/** The answers of `worker-instructions.mjs`. */
const SMALL = {
  'src/price.mjs': "export const total = lines => lines.reduce((sum, { price, amount }) => { if (amount < 0) throw new RangeError('amount'); return sum + price * amount; }, 0);\n",
  'src/folder.mjs': "import os from 'node:os';\nimport path from 'node:path';\nexport const folder = () => path.join(os.homedir(), 'ticket');\n",
};
const prompt = fs.readFileSync(0, 'utf8');
say({ type: 'thread.started', thread_id: thread ?? 'simulated-' + process.pid + '-' + Date.now() });
const answer = async text => {
  say({ type: 'item.completed', item: { type: 'agent_message', text } });
  say({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
};

const line = prompt.split('\n').find(l => l.startsWith('{"epoch":'));
if (line) {
  await delay(Math.min(4, SECONDS) * 1000);
  const { epoch, workers, goal, messages } = JSON.parse(line), folders = [...new Set((goal?.tests ?? ['all']).map(t => t.split('/')[0]))];
  // What waits for a part that failed never starts alone: it is dropped, and everything is asked for again.
  const stuck = workers.open.filter(r => r.waitsFor), waits = workers.open.length > stuck.length || workers.checking?.length || workers.ensembles?.open?.length, reply = { epoch, context: 'simulated' };
  const join = { name: 'join-' + epoch, task: 'Simulated: join the commits of the others.', after: folders.map(f => f + '-' + epoch) };
  if (goal?.reached) reply.finished = true;
  else if (!goal && !messages.some(m => m.source === 'ensemble')) reply.note = 'Simulated: nothing is left.';
  else if (!waits && workers.ensembles && goal && folders.length > 1) {
    const turns = Math.floor((workers.ensembles.turns - 10) / folders.length);
    reply.ensembles = folders.map(f => ({ name: f + '-' + epoch, purpose: 'Simulated: build ' + f, turns, agents: 1, tests: goal.tests.filter(t => t.startsWith(f + '/')) }));
    reply.workers = [join];
  } else if (!waits) reply.workers = [...folders.map(f => ({ name: f + '-' + epoch, task: `Simulated: build <${f}>` })), ...(folders.length > 1 ? [join] : [])];
  if (reply.workers && stuck.length) reply.drop = stuck.map(r => r.name);
  await answer(JSON.stringify(reply));
} else {
  await delay(SECONDS * 1000);
  const tasks = path.join(import.meta.dirname, 'tasks'), small = /Write (src\/\w+\.mjs) as SPEC/.exec(prompt)?.[1], named = /Simulated: build <([\w-]+)>/.exec(prompt)?.[1];
  if (prompt.includes('Simulated: join')) for (const commit of new Set(prompt.match(/\b[a-f0-9]{40}\b/g))) git('merge', '-q', '--no-edit', commit);
  else {
    // One folder of several, or the only task of this repository.
    const place = named && fs.existsSync(named + '/SPEC.md') ? named : '.', spec = path.join(place, 'SPEC.md');
    const task = fs.existsSync(spec) && fs.readdirSync(tasks).find(t => fs.readFileSync(path.join(tasks, t, 'SPEC.md'), 'utf8') === fs.readFileSync(spec, 'utf8'));
    if (task) fs.cpSync(path.join(tasks, task, 'reference/src'), path.join(place, 'src'), { recursive: true });
    else if (SMALL[small]) { fs.mkdirSync('src', { recursive: true }); fs.writeFileSync(small, SMALL[small]); }
    else fs.appendFileSync(git('ls-files').split('\n').at(-1), '\n');
    git('add', '.');
    if (git('status', '--porcelain')) git('commit', '-qm', 'Simulated');
  }
  await answer('Simulated work.');
}

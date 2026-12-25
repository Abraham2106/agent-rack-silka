// Stands in for Codex to rehearse `bench/long.mjs --simulated yes`: no model, no quota. It says nothing about how well agents work,
// only that a run with its faults gets to its end. It copies the reference solution of the task, or merges the commits it is told of.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const say = event => console.log(JSON.stringify(event)), git = (...args) => execFileSync('git', args, { encoding: 'utf8', windowsHide: true }).trim();
const SECONDS = 25, at = process.argv.indexOf('resume'), thread = at > 0 ? process.argv.slice(at + 1).find(a => a.startsWith('simulated-')) : undefined;
const prompt = fs.readFileSync(0, 'utf8');
say({ type: 'thread.started', thread_id: thread ?? 'simulated-' + process.pid + '-' + Date.now() });
const answer = async text => {
  say({ type: 'item.completed', item: { type: 'agent_message', text } });
  say({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
};

const line = prompt.split('\n').find(l => l.startsWith('{"epoch":'));
if (line) {
  await delay(4000);
  const { epoch, workers, goal } = JSON.parse(line), folders = [...new Set(goal.tests.map(t => t.split('/')[0]))];
  // What waits for a part that failed never starts alone: it is dropped, and everything is asked for again.
  const stuck = workers.open.filter(r => r.waitsFor), waits = workers.open.length > stuck.length || workers.checking?.length || workers.ensembles?.open?.length, reply = { epoch, context: 'simulated' };
  const join = { name: 'join-' + epoch, task: 'Simulated: join the commits of the others.', after: folders.map(f => f + '-' + epoch) };
  if (goal.reached) reply.finished = true;
  else if (!waits && workers.ensembles && folders.length > 1) {
    const turns = Math.floor((workers.ensembles.turns - 10) / folders.length);
    reply.ensembles = folders.map(f => ({ name: f + '-' + epoch, purpose: 'Simulated: build ' + f, turns, agents: 1, tests: goal.tests.filter(t => t.startsWith(f + '/')) }));
    reply.workers = [join];
  } else if (!waits) reply.workers = [...folders.map(f => ({ name: f + '-' + epoch, task: `Simulated: build <${f}>` })), ...(folders.length > 1 ? [join] : [])];
  if (reply.workers && stuck.length) reply.drop = stuck.map(r => r.name);
  await answer(JSON.stringify(reply));
} else {
  await delay(SECONDS * 1000);
  const task = /Simulated: build <([\w-]+)>/.exec(prompt)?.[1];
  if (task) {
    fs.cpSync(path.join(import.meta.dirname, 'tasks', task, 'reference/src'), path.join(task, 'src'), { recursive: true });
    git('add', task + '/src');
    if (git('status', '--porcelain')) git('commit', '-qm', 'Simulated ' + task);
  } else for (const commit of new Set(prompt.match(/\b[a-f0-9]{40}\b/g))) git('merge', '-q', '--no-edit', commit);
  await answer('Simulated work.');
}

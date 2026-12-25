// Compares three forms of doing the same task with the same models and the same time. It spends real quota.
//   node bench/run.mjs <results.jsonl> <new or existing folder> [--tasks a,b] [--forms solo,sub,silka] [--times 3] [--minutes 20]
// It goes on where it stopped: what has a valid result is not repeated. Without quota it waits.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { DIRECTOR, WRITER, codex, ensemble, git, repository } from './forms.mjs';
import { score } from './score.mjs';
import { covered, quota, sessions } from './usage.mjs';

const here = import.meta.dirname, root = path.dirname(here), [, , out, dir, ...rest] = process.argv;
const option = (name, value) => { const i = rest.indexOf('--' + name); return i < 0 ? value : rest[i + 1]; };
if (!out || !dir) throw Error('Use: node bench/run.mjs <results.jsonl> <folder> [--tasks a,b] [--forms solo,sub,silka] [--times 3] [--minutes 20]');
const every = fs.readdirSync(path.join(here, 'tasks')).sort();
const tasks = option('tasks', every.join(',')).split(',').map(t => every.find(e => e.startsWith(t)) ?? t);
const forms = option('forms', 'solo,sub,silka').split(','), times = Number(option('times', 3)), MINUTES = Number(option('minutes', 20));
const REQUEST = 'Build everything that SPEC.md describes, in src/. The tests of accept/ are only a few examples. The work is judged with other tests of the same text, which nobody shows you. Change only src/.';
const home = os.homedir(), withoutHome = text => [home.replaceAll('\\', '\\\\'), home.replaceAll('\\', '/'), home].reduce((t, h) => t.replaceAll(h, '~'), text);
const say = text => console.log(new Date().toTimeString().slice(0, 8) + '  ' + text);

/** The files of the text that an example needs: a commit without them cannot pass it. */
function plan(task) {
  const from = path.join(here, 'tasks', task), spec = new Set([...fs.readFileSync(path.join(from, 'SPEC.md'), 'utf8').matchAll(/^## (src\/\S+)/gm)].map(m => m[1]));
  const visit = (file, seen) => { for (const [, f] of fs.readFileSync(file, 'utf8').matchAll(/from '(\.[^']+)'/g)) { const name = path.posix.join('src', path.basename(f)); if (!seen.has(name)) { seen.add(name); visit(path.join(from, 'reference', name), seen); } } return seen; };
  return fs.readdirSync(path.join(from, 'accept')).sort().map(f => ({ file: 'accept/' + f, needs: [...visit(path.join(from, 'accept', f), new Set())].filter(n => spec.has(n)) }));
}
const prepare = (task, place) => repository(place, repo => {
  const from = path.join(here, 'tasks', task);
  fs.cpSync(path.join(from, 'accept'), path.join(repo, 'accept'), { recursive: true });
  fs.copyFileSync(path.join(from, 'SPEC.md'), path.join(repo, 'SPEC.md'));
  fs.writeFileSync(path.join(repo, 'package.json'), '{\n  "type": "module",\n  "scripts": { "test": "node --test \\"accept/*.test.mjs\\"" }\n}\n');
});
/** @param {'solo'|'sub'|'silka'} form */
async function work(form, repo, place, task) {
  if (form !== 'silka') {
    return codex({ repo, place, minutes: MINUTES, sub: form === 'sub', prompt: REQUEST + (form === 'sub' ? ` You can give parts of it to subagents (spawn_agent) with the model ${WRITER}. How to divide and do the work is yours to decide.` : ' How to do the work is yours to decide.') + ' Time matters.' });
  }
  const team = await ensemble({ repo, place, name: task, minutes: MINUTES, request: REQUEST, purpose: 'How to divide and do the work is yours to decide. Time matters.', doneWhen: 'Everything of SPEC.md is in one commit.', limits: 'Change only src/.',
    check: { protect: ['accept', 'SPEC.md', 'package.json'], minutes: 2, tests: plan(task) } });
  const end = await team.wait();
  await team.stop();
  return { end, ...team.result(path.join(place, 'result')) };
}

const read = () => fs.existsSync(out) ? fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
// The order mixes the forms, and is the same each time: what changes in the server during the day reaches all of them.
const order = tasks.flatMap(task => Array.from({ length: times }, (_, i) => forms.map(form => ({ task, form, n: i + 1 }))).flat())
  .map(r => ({ ...r, key: createHash('sha256').update(r.n + r.task + r.form).digest('hex') })).sort((a, b) => a.n - b.n || (a.key < b.key ? -1 : 1));
fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
for (const { task, form, n } of order) {
  for (;;) {
    if (read().some(r => r.task === task && r.form === form && r.n === n && r.valid)) break;
    const q = quota(), full = [q.primary?.used >= 90 && q.primary, q.secondary?.used >= 97 && q.secondary].filter(Boolean).sort((a, b) => b.until - a.until)[0];
    if (full) { say(`no quota (${q.primary?.used} % and ${q.secondary?.used} %): waiting until ${new Date(full.until).toLocaleString()}`); await delay(Math.max(60000, Math.min(full.until - Date.now() + 60000, 2 ** 31 - 1))); continue; }
    const attempt = read().filter(r => r.task === task && r.form === form && r.n === n).length + 1, place = path.resolve(dir, `${task}-${form}-${n}-${attempt}`), repo = prepare(task, place), started = Date.now();
    say(`${task} ${form} ${n}`);
    const r = await work(form, repo, place, task), seconds = (Date.now() - started) / 1000;
    await delay(2000);
    const own = sessions(place, started), sum = list => list.reduce((a, s) => ({ input: a.input + s.input, cached: a.cached + s.cached, output: a.output + s.output }), { input: 0, cached: 0, output: 0 });
    const row = { task, form, n, attempt, at: new Date(started).toISOString(), revision: git(root, 'rev-parse', 'HEAD'), minutes: MINUTES, end: r.end, seconds: Math.round(seconds * 10) / 10, valid: !r.dry, agents: own.length,
      tokens: { [DIRECTOR]: sum(own.filter(s => s.model === DIRECTOR)), [WRITER]: sum(own.filter(s => s.model !== DIRECTOR)) }, outsideAgents: Math.round(seconds - covered(own.flatMap(s => s.turns)) / 1000), looked: own.some(s => s.foreign),
      ...(form === 'silka' ? { workers: r.workers, wakes: r.wakes } : {}), accept: await score(task, r.folder, 'accept'), hidden: await score(task, r.folder), quota: quota() };
    // These results are published with the code, so the folder of who ran them stays out.
    fs.appendFileSync(out, withoutHome(JSON.stringify(row)) + '\n');
    say(`  ${row.end} ${row.seconds} s, examples ${row.accept.passed}/${row.accept.total}, hidden ${row.hidden.passed}/${row.hidden.total}, ${row.agents} agents, quota ${row.quota.primary?.used} % and ${row.quota.secondary?.used} %${row.valid ? '' : ', without quota: it will be repeated'}`);
  }
}
say('all done');

// One ensemble with several tasks and faults on purpose, until its goal is reached. It spends real quota.
//   node bench/long.mjs <new folder> [--tasks 01,02] [--minutes 180] [--agents 2] [--children yes] [--turns 200] [--worker-minutes 15] [--purpose text]
//     [--faults kill@15,hang@30,killall@50,dry@70]     each one at that minute, or `kill@check` during the next check; `dry` lasts until a turn met it
//     [--simulated yes]     a rehearsal without a model: it spends nothing, and proves nothing about agents
// At the end what the journal says has to match the disk: nothing lost, nothing started twice, nobody needed.
import fs from 'node:fs';
import path from 'node:path';
import { journalState } from '../test/journal-files.mjs';
import { CODEX, ensemble, git, repository } from './forms.mjs';
import { plan } from './plan.mjs';
import { score } from './score.mjs';
import { covered, quota, sessions } from './usage.mjs';

const here = import.meta.dirname, [, , dir, ...rest] = process.argv;
if (!dir || fs.existsSync(dir)) throw Error('Use: node bench/long.mjs <new folder> [options]');
const option = (name, value) => { const i = rest.indexOf('--' + name); return i < 0 ? value : rest[i + 1]; };
const every = fs.readdirSync(path.join(here, 'tasks')).sort(), chosen = option('tasks', every.join(',')).split(',').map(t => every.find(e => e.startsWith(t)) ?? t);
const faults = option('faults', '').split(',').filter(Boolean).map(f => { const [how, minute] = f.split('@'); return { how, at: minute === 'check' ? 0 : Number(minute) * 60000, check: minute === 'check' }; }).sort((a, b) => a.at - b.at);
const place = path.resolve(dir), bin = path.join(place, 'codex'), fault = path.join(bin, 'fault'), started = Date.now();
const say = text => { const line = `${new Date().toTimeString().slice(0, 8)}  ${text}`; console.log(line); fs.appendFileSync(path.join(place, 'said.log'), line + '\n'); };

fs.mkdirSync(bin, { recursive: true });
fs.copyFileSync(path.join(here, 'faulty-codex.mjs'), path.join(bin, 'codex.mjs'));
const simulated = option('simulated') === 'yes';
fs.writeFileSync(path.join(bin, 'real'), simulated ? path.join(here, 'simulated-codex.mjs') : CODEX);
const repo = repository(place, folder => {
  for (const task of chosen) {
    fs.cpSync(path.join(here, 'tasks', task, 'accept'), path.join(folder, task, 'accept'), { recursive: true });
    fs.copyFileSync(path.join(here, 'tasks', task, 'SPEC.md'), path.join(folder, task, 'SPEC.md'));
  }
  fs.writeFileSync(path.join(folder, 'package.json'), '{ "type": "module" }\n');
});
const request = `Each folder of this repository has a SPEC.md. Build everything that each one describes, in the src/ of its folder. The tests of accept/ are only a few examples. The work is judged with other tests of the same texts, which nobody shows you. Change only those src/. The result is one commit with all of it.`;
const team = await ensemble({ repo, place, name: 'long', request, purpose: option('purpose', 'How to divide and do the work is yours to decide.'), doneWhen: 'Everything of every SPEC.md is in one commit.', limits: 'Change only the src/ of each folder.',
  minutes: Number(option('minutes', 180)), agents: Number(option('agents', 2)), turns: Number(option('turns', 200)), children: option('children') === 'yes', workerMinutes: Number(option('worker-minutes', 15)), codexBin: path.join(bin, 'codex.mjs'),
  check: { protect: chosen.flatMap(t => [t + '/accept', t + '/SPEC.md']).concat('package.json'), minutes: 10, tests: chosen.flatMap(t => plan(t).map(c => ({ file: t + '/' + c.file, needs: c.needs.map(n => t + '/' + n) }))) } });
say(`started with ${chosen.length} tasks, quota ${JSON.stringify(quota())}`);
const met = () => fs.existsSync(path.join(bin, 'faults.jsonl')) ? fs.readFileSync(path.join(bin, 'faults.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [];
/** The hung agent is still there. Another fault now would end it, and nobody would see if Silka does. */
const hanging = () => met().some(m => { try { return m.how === 'hang' && process.kill(m.pid, 0); } catch { return false; } });
const done = [];
let told = 0, seen = '';
const end = await team.wait(async (db, state) => {
  const kinds = Object.values(db.events).map(e => e.view.kind), checking = kinds.filter(k => k === 'verification-request').length > kinds.filter(k => k === 'verdict').length;
  if (faults.length && Date.now() - started >= faults[0].at && (!faults[0].check || checking) && !fs.existsSync(fault) && !hanging()) {
    const { how } = faults.shift();
    say('fault: ' + how);
    done.push({ how, at: new Date().toISOString() });
    if (how === 'kill' || how === 'killall') await team.crash(how === 'killall');
    else fs.writeFileSync(fault, how);
  }
  // Somebody met it: from now on the account has usage again, and the ensemble has to notice that by itself.
  if (met().some(m => m.how === 'dry') && fs.existsSync(fault) && fs.readFileSync(fault, 'utf8') === 'dry') fs.rmSync(fault);
  const all = Object.values(db.events).filter(e => ['goal-reached', 'goal-settled', 'needs-human', 'verdict', 'worker-finished'].includes(e.view.kind));
  for (const { view } of all.slice(told)) say(`${view.kind} ${view.text.replaceAll(/\s+/g, ' ').slice(0, 220)}`);
  told = all.length;
  const now = `turn ${state?.epoch}, ${Object.values(state?.workers ?? {}).filter(w => !w.done).length} working${state?.dry ? ', out of usage' : ''}${state?.blocked ? ', blocked: ' + state.blocked : ''}`;
  if (now !== seen) { seen = now; say(now); }
});
await team.stop();
const db = journalState(path.join(team.conf, 'persistent-runs')), result = team.result(path.join(place, 'result'));
const receipts = path.join(team.conf, 'launch-receipts/authority'), turns = fs.readdirSync(receipts).filter(f => f.endsWith('.json')).map(f => JSON.parse(fs.readFileSync(path.join(receipts, f), 'utf8')));
const states = Object.values(db.coordinators), workers = states.flatMap(s => Object.values(s.workers ?? {})), delivered = Object.values(db.events).filter(e => e.view.kind === 'worker-finished').map(e => JSON.parse(e.view.text));
const commits = [...new Set(delivered.flatMap(d => [d.commit, d.kept]).filter(Boolean))];
const exists = commit => { try { git(repo, 'cat-file', '-e', commit + '^{commit}'); return true; } catch { return false; } };
// A request belongs to one worker, and Codex itself never recorded more turns than Silka launched.
const asked = states.flatMap(s => (s.requests ?? []).filter(r => r.state === 'launched').map(r => r.id));
const own = sessions(place, started), hours = (Date.now() - started) / 3600000, hidden = [];
for (const task of chosen) { const r = await score(task, path.join(result.folder, task)); hidden.push({ task, passed: r.passed, total: r.total, failed: r.failed }); }
const report = { ...(simulated ? { simulated } : {}), end, hours: Math.round(hours * 100) / 100, revision: git(path.dirname(here), 'rev-parse', 'HEAD'), faults: done, met: met(), ensembles: states.length, workers: workers.length, turns: turns.length,
  children: Object.values(db.ensembles).filter(e => e.id !== team.row.id).map(e => ({ name: e.name, wholeRequest: e.charter.originalRequest === request, ended: db.coordinators[e.id]?.closed ?? null, reached: db.coordinators[e.id]?.reached ?? null, wakes: db.coordinators[e.id]?.history.length ?? 0, workers: Object.keys(db.coordinators[e.id]?.workers ?? {}).length })),
  lostCommits: commits.filter(c => !exists(c)), startedTwice: { requests: asked.length - new Set(asked).size, turns: Math.max(0, own.flatMap(s => s.turns).length - turns.length) }, turnsCodexRecorded: own.flatMap(s => s.turns).length, needsPerson: Object.values(db.events).filter(e => e.view.kind === 'needs-human').map(e => e.view.text),
  blocked: states.filter(s => s.blocked).map(s => s.blocked), settled: db.coordinators[team.row.id]?.settled ?? null, outsideAgents: Math.round((Date.now() - started - covered(own.flatMap(s => s.turns))) / 1000), hidden,
  tokens: Object.fromEntries([...new Set(own.map(s => s.model))].map(m => [m, own.filter(s => s.model === m).reduce((a, s) => ({ input: a.input + s.input, cached: a.cached + s.cached, output: a.output + s.output }), { input: 0, cached: 0, output: 0 })])), quota: quota() };
fs.writeFileSync(path.join(place, 'report.json'), JSON.stringify(report, null, 2));
say(JSON.stringify(report, null, 1));

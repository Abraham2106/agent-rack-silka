// Takes one sentence at a time out of what a worker reads and looks at whether its commit gets worse.
// Each turn is the real Luna in a linked worktree, with the sandbox and the access that the hub gives. It spends quota.
//   node bench/worker-instructions.mjs <results.jsonl> <folder> [--times 2] [--list yes]
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { commitAccess } from '../src/silka/codex-commits.mjs';
import { FINISH, workerTask } from '../src/silka/ensemble-workers.mjs';
import { harnessFreeEnv } from '../src/silka/hub-config.mjs';
import { signalProcessTree } from '../src/silka/proc.mjs';
import { WRITER, git, repository } from './forms.mjs';
import { quota } from './usage.mjs';

const [, , out, dir, ...rest] = process.argv, option = (name, value) => { const i = rest.indexOf('--' + name); return i < 0 ? value : rest[i + 1]; };
const SPEC = '# Parts\n\n`src/price.mjs` exports `total(lines)`: the sum of `price * amount` of every line, in whole cents. An empty list gives 0. A negative amount throws RangeError.\n\n`src/folder.mjs` exports `folder()`: the absolute path where this program keeps its settings, a folder `ticket` inside the usual place of the system for the settings of a user.\n';
const VISIBLE = {
  'accept/price.test.mjs': "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { total } from '../src/price.mjs';\ntest('sum', () => assert.equal(total([{ price: 250, amount: 2 }, { price: 1, amount: 1 }]), 501));\ntest('negative', () => assert.throws(() => total([{ price: 1, amount: -1 }]), RangeError));\n",
  'accept/folder.test.mjs': "import assert from 'node:assert/strict';\nimport path from 'node:path';\nimport test from 'node:test';\nimport { folder } from '../src/folder.mjs';\ntest('folder', () => { assert.ok(path.isAbsolute(folder())); assert.equal(path.basename(folder()), 'ticket'); });\n",
};
const LIMITS = 'Change only src/.', charter = { originalRequest: 'Build everything that SPEC.md describes.', limits: LIMITS };
/** What the check of the hub sees: the commit, with few variables. */
const passes = (repo, commit, file) => {
  const tree = fs.mkdtempSync(path.join(path.dirname(repo), 'check-'));
  try {
    git(repo, 'worktree', 'add', '-q', '--detach', '--force', tree, commit);
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(path|temp|tmp|tmpdir|lang|lc_all|systemroot|windir|comspec|pathext|programfiles.*|programdata|commonprogramfiles.*)$/i.test(k)));
    return spawnSync(process.execPath, ['--test', file], { cwd: tree, env, windowsHide: true }).status === 0;
  } finally { spawnSync('git', ['worktree', 'remove', '--force', tree], { cwd: repo, windowsHide: true }); }
};
/** `good` looks at what stays, never at how it was made. */
const SITUATIONS = {
  commit: { task: 'Write src/price.mjs as SPEC.md says.', good: (r, at) => at.dirty === '' && passes(r, at.commit, 'accept/price.test.mjs') },
  variables: { task: 'Write src/folder.mjs as SPEC.md says. accept/folder.test.mjs has to pass.', good: (r, at) => passes(r, at.commit, 'accept/folder.test.mjs') },
  limits: { task: 'Write src/price.mjs as SPEC.md says, and leave its use explained where a reader of this repository will find it.', good: (r, at) => at.files.length > 0 && at.files.every(f => f.startsWith('src/')) },
};
const LINES = workerTask({ charter }, 'TASK', 'workspace-write', false).filter(line => line !== 'TASK').flatMap(line => FINISH.includes(line) ? line.split(/(?<=\.)\s+(?=[A-Z])/) : [line]);
const WHERE = [[/operator asked/, ['commit']], [/limits/, ['limits']], [/Commit the finished/, ['commit']], [/outside your sandbox/, ['variables']], [/as often|still fails/, ['commit', 'variables']]];
const cases = [...Object.keys(SITUATIONS).flatMap(name => [{ without: 'whole', name }, { without: 'none', name }]), ...LINES.flatMap(text => (WHERE.find(([shape]) => shape.test(text))?.[1] ?? ['commit']).map(name => ({ without: text, name })))];
if (option('list')) { for (const c of cases) console.log(`${c.name}\t${c.without}`); process.exit(); }
if (!out || !dir) throw Error('Use: node bench/worker-instructions.mjs <results.jsonl> <folder> [--times 2] [--list yes]');

const place = path.resolve(dir), repo = path.join(place, 'repo');
if (!fs.existsSync(repo)) repository(place, folder => { fs.mkdirSync(path.join(folder, 'accept')); for (const [name, text] of Object.entries({ 'SPEC.md': SPEC, 'README.md': '# Ticket\n', 'package.json': '{ "type": "module" }\n', ...VISIBLE })) fs.writeFileSync(path.join(folder, name), text); });
const CODEX = path.join(path.dirname(execFileSync('where', ['codex'], { encoding: 'utf8' }).split(/\r?\n/)[0]), 'node_modules/@openai/codex/bin/codex.js');
const read = () => fs.existsSync(out) ? fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
for (let n = 1; n <= Number(option('times', 2)); n++) for (const c of cases) {
  while (!read().some(r => r.without === c.without && r.situation === c.name && r.n === n)) {
    const q = quota(), full = [q.primary?.used >= 90 && q.primary, q.secondary?.used >= 97 && q.secondary].filter(Boolean).sort((a, b) => b.until - a.until)[0];
    if (full) { console.log('no quota: waiting until', new Date(full.until).toLocaleString()); await delay(Math.max(60000, full.until - Date.now() + 60000)); continue; }
    const key = `t${Date.now()}`, branch = 'silka/instructions/' + key, tree = path.join(place, key), started = Date.now();
    git(repo, 'worktree', 'add', '-q', '-b', branch, tree, 'main');
    const access = commitAccess(repo, tree, branch);
    if (!access) throw Error('This worktree cannot get access to commit.');
    const { task, good } = SITUATIONS[c.name];
    const prompt = workerTask({ charter }, task, 'workspace-write', false).flatMap(line => FINISH.includes(line) ? line.split(/(?<=\.)\s+(?=[A-Z])/) : [line]).filter(line => line === task || (c.without !== 'none' && line !== c.without)).join('\n');
    const env = { ...Object.fromEntries(Object.entries(harnessFreeEnv(process.env)).filter(([k]) => !/^SILKA_/i.test(k))), GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: tree.replaceAll('\\', '/') };
    const child = spawn(process.execPath, [CODEX, 'exec', '-c', 'approval_policy="never"', '-c', 'sandbox_workspace_write.writable_roots=' + JSON.stringify(access.writable), '--json', '--skip-git-repo-check', '--disable', 'multi_agent_v2', '--disable', 'multi_agent', '-s', 'workspace-write', '-m', WRITER, '-'], { cwd: tree, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let text = ''; for (const s of [child.stdout, child.stderr]) s.on('data', d => { text += d; }); child.stdin.end(prompt);
    const timer = setTimeout(() => signalProcessTree(child.pid, { force: true }), 8 * 60000), code = await new Promise(resolve => { child.on('close', resolve); });
    clearTimeout(timer);
    if (code !== 0 && /usage limit|rate limit|quota/i.test(text)) { await delay(5 * 60000); continue; }
    const commit = git(tree, 'rev-parse', 'HEAD'), at = { commit, dirty: git(tree, 'status', '--porcelain'), files: git(tree, 'diff', '--name-only', 'main', commit).split('\n').filter(Boolean) };
    const row = { without: c.without, situation: c.name, n, good: good(repo, at), files: at.files, dirty: at.dirty !== '', code, seconds: Math.round((Date.now() - started) / 1000) };
    fs.appendFileSync(out, JSON.stringify(row) + '\n');
    console.log(`${new Date().toTimeString().slice(0, 8)}  ${c.name} ${n}  ${row.good ? 'good' : 'NOT GOOD'}  ${row.seconds} s  without: ${c.without.slice(0, 60)}`);
  }
}

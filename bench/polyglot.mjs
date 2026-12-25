// A sample of the Aider polyglot benchmark, chosen by a fixed rule before any run. It spends real quota and needs Docker with
// the image of the benchmark itself:  docker build -f benchmark/Dockerfile -t aider-benchmark .   (in a copy of Aider-AI/aider)
//   node bench/polyglot.mjs <polyglot-benchmark folder> <results.jsonl> <folder> [--forms silka,solo] [--count 30] [--minutes 15]
//   node bench/polyglot.mjs <polyglot-benchmark folder> --check [--count 30] [--only text]     the example solutions have to pass, without any agent
// The procedure is the one of Aider: the agent gets the text and the files to change, not the tests. If the tests fail it sees
// what they printed and has one more try. The score is what passes by then.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DIRECTOR, WRITER, codex, ensemble, git, repository } from './forms.mjs';
import { quota, sessions } from './usage.mjs';

const [, , source, ...rest] = process.argv, [out, dir] = rest;
const option = (name, value) => { const i = rest.indexOf('--' + name); return i < 0 ? value : rest[i + 1]; };
const MINUTES = Number(option('minutes', 15)), home = os.homedir();
const say = text => console.log(new Date().toTimeString().slice(0, 8) + '  ' + text);

const every = fs.readdirSync(source).filter(l => fs.existsSync(path.join(source, l, 'exercises/practice'))).flatMap(l => fs.readdirSync(path.join(source, l, 'exercises/practice')).map(name => `${l}/exercises/practice/${name}`));
const key = name => createHash('sha256').update('silka polyglot 1 ' + name).digest('hex');
const sample = every.sort((a, b) => key(a) < key(b) ? -1 : 1).slice(0, Number(option('count', 30))).filter(name => name.includes(option('only', '')));

/** What the agent may change, as `benchmark.py` decides it. */
function exercise(name) {
  const from = path.join(source, name), { files } = JSON.parse(fs.readFileSync(path.join(from, '.meta/config.json'), 'utf8'));
  const hidden = new Set(['CMakeLists.txt', 'Cargo.toml', ...files.test ?? [], ...files.example ?? []]);
  const solution = files.solution.filter(f => !hidden.has(f)), list = solution.map(f => path.basename(f)).join(' ');
  const text = ['introduction', 'instructions', 'instructions.append'].map(n => path.join(from, '.docs', n + '.md')).filter(f => fs.existsSync(f)).map(f => fs.readFileSync(f, 'utf8')).join('');
  return { from, tests: files.test, examples: files.example ?? [], solution, list,
    ask: `${text}\n####\n\nUse the above instructions to modify the supplied files: ${list}\nDon't change the names of existing functions or classes, as they may be referenced from other code like unit tests, etc.\nOnly use standard libraries, don't suggest installing any packages.\n` };
}

const COMMANDS = { '.py': 'pytest', '.rs': 'cargo test -- --include-ignored', '.go': 'go test ./...', '.js': '/aider/benchmark/npm-test.sh', '.cpp': '/aider/benchmark/cpp-test.sh', '.java': './gradlew test' };
/** The original exercise with these files in it, tested in the container. Empty when it passes. @param {(file:string)=>string} at @param {string} [manifest] */
function errors(name, at, manifest) {
  const { from, tests, solution } = exercise(name), folder = fs.mkdtempSync(path.join(os.tmpdir(), 'polyglot-'));
  try {
    fs.cpSync(from, folder, { recursive: true, filter: f => path.basename(f) !== '.meta' });
    for (const file of solution) if (fs.existsSync(at(file))) fs.copyFileSync(at(file), path.join(folder, file));
    if (manifest) fs.copyFileSync(manifest, path.join(folder, 'Cargo.toml'));
    for (const file of tests.filter(f => f.endsWith('.java'))) fs.writeFileSync(path.join(folder, file), fs.readFileSync(path.join(folder, file), 'utf8').replace(/@Disabled\([^)]*\)\s*\n/g, ''));
    const command = COMMANDS[tests.map(f => path.extname(f)).find(e => COMMANDS[e])], place = path.basename(name);
    const r = spawnSync('docker', ['run', '--rm', '--memory=6g', '-v', folder + ':/in:ro', 'aider-benchmark', 'bash', '-c',
      `cp -r /in /${place} && cd /${place} && { chmod +x gradlew 2>/dev/null; sed -i 's/\\r$//' gradlew 2>/dev/null; timeout 180 ${command} 2>&1; }`], { encoding: 'utf8', maxBuffer: 1e8, windowsHide: true });
    if (r.status === 124) return 'Tests timed out!';
    if (r.status === null || r.status === 125) throw Error('Docker did not run: ' + (r.stderr || r.error));
    return r.status === 0 ? '' : (r.stdout.replace(/\bin \d+\.\d+s\b/g, '') || 'The tests failed.');
  } finally { fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 }); }
}

if (rest.includes('--check')) {
  let bad = 0;
  for (const name of sample) {
    const { from, solution, examples } = exercise(name);
    // An example in Rust can use a library that its own manifest names. The agent is told to use none.
    const manifest = [path.join(from, '.meta/Cargo-example.toml')].find(f => fs.existsSync(f));
    // The examples keep the extension of the file that they stand for.
    const text = errors(name, file => path.join(from, examples.filter(e => path.extname(e) === path.extname(file)).find((e, _i, all) => all.length === 1 || path.basename(e) === path.basename(file)) ?? examples[solution.indexOf(file)] ?? 'none'), manifest);
    say(`${name} ${text ? 'FAILS' : 'passes'}`);
    if (text) { bad += 1; console.log(text.slice(-600)); }
  }
  process.exit(bad ? 1 : 0);
}

const read = () => fs.existsSync(out) ? fs.readFileSync(out, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
for (const name of sample) for (const form of option('forms', 'silka,solo').split(',')) {
  while (!read().some(r => r.exercise === name && r.form === form && r.valid)) {
    const q = quota(), full = [q.primary?.used >= 90 && q.primary, q.secondary?.used >= 97 && q.secondary].filter(Boolean).sort((a, b) => b.until - a.until)[0];
    if (full) { say(`no quota: waiting until ${new Date(full.until).toLocaleString()}`); await delay(Math.max(60000, Math.min(full.until - Date.now() + 60000, 2 ** 31 - 1))); continue; }
    const { from, solution, ask, list } = exercise(name), started = Date.now(), attempt = read().filter(r => r.exercise === name && r.form === form).length + 1;
    const place = path.resolve(dir, `${name.split('/')[0]}-${path.basename(name)}-${form}-${attempt}`);
    say(`${name} ${form}`);
    const repo = repository(place, folder => { for (const file of solution) { fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true }); fs.copyFileSync(path.join(from, file), path.join(folder, file)); } });
    const team = form === 'silka' ? await ensemble({ repo, place, name: path.basename(name), minutes: 2 * MINUTES, request: ask, purpose: 'How to divide and do the work is yours to decide.', doneWhen: `The work is in one commit that changes only ${list}.`, limits: 'Change only ' + list + '.' }) : undefined;
    const passes = [];
    let dry = false, prompt = ask;
    for (let i = 0; i < 2; i++) {
      let folder;
      if (team) {
        if (i) team.post(prompt);
        await team.wait();
        const r = team.result(path.join(place, 'result-' + (i + 1)));
        dry = r.dry; folder = r.folder;
      } else {
        const r = await codex({ repo, place, prompt, minutes: MINUTES, resume: i > 0 });
        dry ||= r.dry; folder = r.folder;
      }
      const text = errors(name, file => path.join(folder, file));
      passes.push(!text);
      if (!text || dry) break;
      prompt = `${text}\n####\n\nSee the testing errors above.\nThe tests are correct, don't try and change them.\nFix the code in ${list} to resolve the errors.\n`;
    }
    await team?.stop();
    await delay(2000);
    const own = sessions(place, started), sum = list => list.reduce((a, s) => ({ input: a.input + s.input, cached: a.cached + s.cached, output: a.output + s.output }), { input: 0, cached: 0, output: 0 });
    const row = { exercise: name, form, attempt, at: new Date(started).toISOString(), revision: git(path.dirname(import.meta.dirname), 'rev-parse', 'HEAD'), passes, seconds: Math.round((Date.now() - started) / 1000), valid: !dry,
      tokens: { [DIRECTOR]: sum(own.filter(s => s.model === DIRECTOR)), [WRITER]: sum(own.filter(s => s.model !== DIRECTOR)) }, quota: quota() };
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.appendFileSync(out, JSON.stringify(row).replaceAll(home.replaceAll('\\', '\\\\'), '~') + '\n');
    say(`  ${passes.join(' ')}  ${row.seconds} s, quota ${row.quota.primary?.used} % and ${row.quota.secondary?.used} %`);
  }
}
say('all done');

// Lint/type ratchet. Measures four numbers and compares them to the committed
// baseline (docs/lint-baseline.json); fails if ANY number went up.
//   node scripts/ratchet.mjs            check against the baseline
//   node scripts/ratchet.mjs --write    rewrite the baseline (only to LOWER it)
//   node scripts/ratchet.mjs --json     print the measurement
// Metrics: tsc errors per file (tsconfig.ratchet.json), eslint warnings+errors
// per rule (src/, shims/, scripts/), static import cycles (elementary), and
// suppression comments (eslint-disable / @ts-ignore / @ts-expect-error / @ts-nocheck).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const baselineFile = path.join(root, 'docs', 'lint-baseline.json');
const bin = (name) => path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? `${name}.cmd` : name);
const run = (cmd, args) => spawnSync(cmd, args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, shell: process.platform === 'win32' });
const norm = (p) => p.replaceAll('\\', '/');

function trackedFiles(globs) {
  const r = spawnSync('git', ['ls-files', ...globs], { cwd: root, encoding: 'utf8' });
  return r.stdout.split(/\r?\n/).filter(Boolean).map(norm);
}

export function measureTsc() {
  const r = run(bin('tsc'), ['-p', 'tsconfig.ratchet.json', '--noEmit', '--pretty', 'false']);
  const perFile = {};
  for (const line of (r.stdout + r.stderr).split(/\r?\n/)) {
    const m = /^(.+?)\((\d+),(\d+)\): error TS\d+/.exec(line);
    if (m) perFile[norm(m[1])] = (perFile[norm(m[1])] ?? 0) + 1;
  }
  return perFile;
}

export function measureEslint() {
  const r = run(bin('eslint'), ['-c', 'eslint.ratchet.config.mjs', 'src', 'shims', 'scripts', '-f', 'json']);
  const perRule = {};
  const files = JSON.parse(r.stdout || '[]');
  for (const f of files) for (const msg of f.messages) {
    const key = msg.ruleId ?? 'parse-error';
    perRule[key] = (perRule[key] ?? 0) + 1;
  }
  return perRule;
}

function importGraph() {
  const files = trackedFiles(['src/**/*.mjs', 'shims/**/*.mjs']);
  const known = new Set(files);
  const graph = new Map(files.map((f) => [f, new Set()]));
  const re = /(?:^|\n)\s*(?:import|export)\s[^'"`;]*?from\s*['"](\.[^'"]+)['"]|(?:^|\n)\s*import\s*['"](\.[^'"]+)['"]/g;
  for (const file of files) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    for (const m of text.matchAll(re)) {
      const spec = m[1] ?? m[2];
      const target = norm(path.posix.normalize(path.posix.join(path.posix.dirname(file), spec)));
      if (known.has(target) && target !== file) graph.get(file).add(target);
      else if (target === file) graph.get(file).add(target);
    }
  }
  return graph;
}

// Elementary cycles of the static import graph (Johnson-style DFS, each cycle
// counted once, rooted at its lexicographically smallest node).
export function measureCycles() {
  const graph = importGraph();
  const nodes = [...graph.keys()].sort();
  let count = 0;
  for (const start of nodes) {
    const path_ = [start];
    const onPath = new Set([start]);
    const walk = (node) => {
      for (const next of graph.get(node)) {
        if (next === start) { count += 1; continue; }
        if (next < start || onPath.has(next)) continue;
        onPath.add(next); path_.push(next);
        walk(next);
        path_.pop(); onPath.delete(next);
      }
    };
    walk(start);
  }
  return count;
}

// Double casts through `object`/`unknown` (`/** @type {object} */ (fn)` wrapped in a
// second @type) are the JSDoc equivalent of `as unknown as`: they silence tsc without
// typing the callee. They are tolerated only as counted debt that must reach zero.
export function measureTypeEscapes() {
  const files = trackedFiles(['src/**/*.mjs', 'shims/**/*.mjs']);
  let count = 0;
  for (const file of files) {
    count += (fs.readFileSync(path.join(root, file), 'utf8').match(/@type \{(?:object|unknown)\}\s*\*\/\s*\(/g) ?? []).length;
  }
  return count;
}

export function measureSuppressions() {
  const files = [...new Set(trackedFiles(['src/**/*.mjs', 'shims/**/*.mjs', 'scripts/**/*.mjs', 'test/*.mjs', 'test/**/*.mjs']))];
  const re = /eslint-disable|@ts-ignore|@ts-expect-error|@ts-nocheck/g;
  let count = 0;
  for (const file of files) {
    if (file === 'scripts/ratchet.mjs') continue;
    count += (fs.readFileSync(path.join(root, file), 'utf8').match(re) ?? []).length;
  }
  return count;
}

const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);

export function measureAll() {
  const tscPerFile = measureTsc();
  const eslintPerRule = measureEslint();
  return {
    tscErrors: sum(tscPerFile), tscPerFile, eslintTotal: sum(eslintPerRule), eslintPerRule,
    importCycles: measureCycles(), suppressions: measureSuppressions(), typeEscapes: measureTypeEscapes(),
  };
}

export function compare(baseline, now) {
  const failures = [];
  const up = (label, a, b) => { if (b > a) failures.push(`${label}: ${a} -> ${b}`); };
  up('tscErrors', baseline.tscErrors, now.tscErrors);
  up('eslintTotal', baseline.eslintTotal, now.eslintTotal);
  up('importCycles', baseline.importCycles, now.importCycles);
  up('suppressions', baseline.suppressions, now.suppressions);
  up('typeEscapes', baseline.typeEscapes ?? 0, now.typeEscapes);
  // Per file: a file that was clean (absent from the baseline) must stay clean.
  // Files with errors may shift errors between each other: typing a module makes
  // its importers see real types, so their counts can rise while the total falls.
  for (const [file, n] of Object.entries(now.tscPerFile)) {
    if (!(file in baseline.tscPerFile)) failures.push(`tsc ${file}: 0 -> ${n} (file was clean)`);
  }
  for (const [rule, n] of Object.entries(now.eslintPerRule)) up(`eslint ${rule}`, baseline.eslintPerRule[rule] ?? 0, n);
  return failures;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const now = measureAll();
  if (process.argv.includes('--json')) { console.log(JSON.stringify(now, null, 2)); process.exit(0); }
  if (process.argv.includes('--write')) {
    const old = fs.existsSync(baselineFile) ? JSON.parse(fs.readFileSync(baselineFile, 'utf8')) : null;
    if (old) {
      const worse = compare(old, now);
      if (worse.length) { console.error('Refusing to raise the baseline:\n  ' + worse.join('\n  ')); process.exit(1); }
    }
    fs.writeFileSync(baselineFile, JSON.stringify(now, null, 2) + '\n');
    console.log(`baseline written: tsc ${now.tscErrors}, eslint ${now.eslintTotal}, cycles ${now.importCycles}, suppressions ${now.suppressions}, typeEscapes ${now.typeEscapes}`);
    process.exit(0);
  }
  const baseline = JSON.parse(fs.readFileSync(baselineFile, 'utf8'));
  const failures = compare(baseline, now);
  console.log(`ratchet: tsc ${baseline.tscErrors}->${now.tscErrors}, eslint ${baseline.eslintTotal}->${now.eslintTotal}, cycles ${baseline.importCycles}->${now.importCycles}, suppressions ${baseline.suppressions}->${now.suppressions}, typeEscapes ${baseline.typeEscapes ?? 0}->${now.typeEscapes}`);
  if (failures.length) { console.error('RATCHET FAILED (a number went up):\n  ' + failures.join('\n  ')); process.exit(1); }
}

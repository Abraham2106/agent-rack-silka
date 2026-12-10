#!/usr/bin/env node
// Reproducible-packaging check (MISSION §7.15): `npm run pack:check` packs the
// package twice into a temp dir, extracts both tarballs, and asserts identical
// sorted (name, sha256) file lists — tar entry timestamps/modes may vary, file
// contents must not. It then "installs" by unpacking into a fresh temp dir
// (a dependency fetch would need the network, which this check never uses)
// and runs the packaged CLI's `--help`, which loads no dependencies.
// `npm pack` works with `private: true` (only `npm publish` is refused), so
// the package stays private until a real publish decision exists.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IS_WIN = process.platform === 'win32';
const NPM = IS_WIN ? 'npm.cmd' : 'npm';
const REQUIRED = [
  'src/silka/cli.mjs',
  'src/silka/templates.mjs',
  'scripts/setup.mjs',
  'scripts/setup-native.mjs',
  'scripts/pack-check.mjs',
  'shims/agent-shim.mjs',
  'skills/delegate/SKILL.md',
];
const BANNED_PREFIXES = ['test/', 'evals/perf/', 'evals/reports/', '.silka/', 'docs/', 'shims/logs/'];

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', shell: IS_WIN && cmd === NPM, timeout: 180_000, ...opts });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed (${r.status}):\n${r.stdout}\n${r.stderr}`);
  return r;
}

function packInto(dest) {
  fs.mkdirSync(dest, { recursive: true });
  const r = run(NPM, ['pack', '--json', '--pack-destination', dest], { cwd: ROOT });
  const json = JSON.parse(r.stdout.slice(r.stdout.indexOf('[')));
  const filename = json[0]?.filename;
  if (!filename) throw new Error('npm pack --json returned no filename');
  return path.join(dest, filename);
}

function extract(tgz, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  run('tar', ['-xzf', tgz, '-C', outDir]);
  return path.join(outDir, 'package');
}

function fileHashes(pkgDir) {
  const out = [];
  const walk = (cur, rel) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      const file = path.join(cur, entry.name);
      if (entry.isDirectory()) walk(file, childRel);
      else if (entry.isFile()) out.push([childRel, createHash('sha256').update(fs.readFileSync(file)).digest('hex')]);
    }
  };
  walk(pkgDir, '');
  return out.sort(([a], [b]) => a.localeCompare(b));
}

function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-pack-check-'));
  try {
    const first = extract(packInto(path.join(tmp, 'a')), path.join(tmp, 'x-a'));
    const second = extract(packInto(path.join(tmp, 'b')), path.join(tmp, 'x-b'));
    const hashesA = fileHashes(first);
    const hashesB = fileHashes(second);
    const serA = JSON.stringify(hashesA);
    const serB = JSON.stringify(hashesB);
    if (serA !== serB) {
      const only = (xs, ys) => xs.filter(([name, h]) => !ys.some(([n, hh]) => n === name && hh === h));
      throw new Error(`pack reproducibility failed.\nonly in first: ${JSON.stringify(only(hashesA, hashesB))}\nonly in second: ${JSON.stringify(only(hashesB, hashesA))}`);
    }
    const names = hashesA.map(([name]) => name);
    for (const required of REQUIRED) {
      if (!names.includes(required)) throw new Error(`tarball is missing ${required}`);
    }
    for (const prefix of BANNED_PREFIXES) {
      if (names.some((name) => name.startsWith(prefix))) throw new Error(`tarball must exclude ${prefix}*`);
    }
    const logFiles = names.filter((name) => name.toLowerCase().endsWith('.log'));
    if (logFiles.length > 0) throw new Error(`tarball must exclude log files: ${logFiles.join(', ')}`);

    // Install check: the first unpack above is the fresh-dir install; run its CLI.
    const cli = path.join(first, 'src', 'silka', 'cli.mjs');
    const help = run(process.execPath, [cli, '--help'], { cwd: first });
    if (!help.stdout.includes('silka template')) throw new Error('packaged CLI --help does not list template commands');

    console.log(`pack:check OK — ${names.length} files, two packs byte-identical by (name, sha256)`);
    console.log(`pack:check install OK — unpacked to a fresh dir, node src/silka/cli.mjs --help ran (no network, no hub)`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

try {
  main();
} catch (err) {
  console.error(`pack:check FAILED — ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { observedDiff } from '../src/silka/project-evidence.mjs';
import { diffSummary } from '../src/silka/tasks/git.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-observed-diff-'));
process.env.SILKA_CONFIG_DIR = path.join(dir, 'config');
const root = path.join(dir, 'repo');
fs.mkdirSync(root);
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const samples = { old: [], new: [] };
try {
  git('init', '-q');
  git('config', 'user.name', 'Silka fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'before\n');
  git('add', 'tracked.txt'); git('commit', '-qm', 'baseline');
  const base = git('rev-parse', 'HEAD');
  fs.writeFileSync(path.join(root, 'tracked.txt'), 'after\n');
  fs.writeFileSync(path.join(root, 'untracked.txt'), 'new\n');
  const old = () => {
    const { statText: _ignored, ...result } = diffSummary(root, base, { repoRoot: root });
    return result;
  };
  const next = () => observedDiff(root, base);
  assert.deepEqual(next(), old());
  for (let i = 0; i < 20; i++) {
    for (const arm of i % 2 ? ['new', 'old'] : ['old', 'new']) {
      const start = performance.now();
      (arm === 'old' ? old : next)();
      samples[arm].push(performance.now() - start);
    }
  }
  const median = (values) => {
    const x = [...values].sort((a, b) => a - b);
    return (x[x.length / 2 - 1] + x[x.length / 2]) / 2;
  };
  const a = median(samples.old), b = median(samples.new);
  console.log(JSON.stringify({ segment: 'Git observation only', platform: process.platform,
    pairs: samples.old.length, oldMs: a, newMs: b, speedup: a / b, samples }, null, 2));
} finally { fs.rmSync(dir, { recursive: true, force: true }); }

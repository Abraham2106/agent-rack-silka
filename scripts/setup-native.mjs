#!/usr/bin/env node
// Keep blanket lifecycle scripts disabled. Linux node-pty has no prebuild in
// the pinned package, so run only its own build if agent-rack cannot load it.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const loadPty = `
  const { createRequire } = require('node:module');
  const pty = createRequire(process.argv[1])('node-pty');
  if (typeof pty.spawn !== 'function') process.exitCode = 1;
`;

export function ensureLinuxPty(repoRoot = root) {
  if (process.platform !== 'linux') return;
  const server = path.join(repoRoot, 'node_modules', 'agent-rack', 'bin', 'agent-rack.js');
  if (!fs.existsSync(server)) throw new Error('There are no dependencies. I ran npm ci before npm run setup: native.');
  const probe = () => spawnSync(process.execPath, ['-e', loadPty, server], {
    cwd: repoRoot, stdio: 'ignore',
  }).status === 0;
  if (probe()) return;

  console.log('Preparing node-pty for Linux…');
  const rebuild = spawnSync('npm', ['rebuild', 'node-pty', '--ignore-scripts=false', '--foreground-scripts'], {
    cwd: repoRoot, stdio: 'inherit',
  });
  if (rebuild.status !== 0 || !probe()) {
    throw new Error('It could not load node-pty. Install Python 3, Make and a C/C + + compiler, check access to Node.js headers and run npm run setup: native.');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    ensureLinuxPty();
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}

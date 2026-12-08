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
  if (!fs.existsSync(server)) throw new Error('Faltan dependencias. Corré npm ci antes de npm run setup:native.');
  const probe = () => spawnSync(process.execPath, ['-e', loadPty, server], {
    cwd: repoRoot, stdio: 'ignore',
  }).status === 0;
  if (probe()) return;

  console.log('Preparando node-pty para Linux…');
  const rebuild = spawnSync('npm', ['rebuild', 'node-pty', '--ignore-scripts=false', '--foreground-scripts'], {
    cwd: repoRoot, stdio: 'inherit',
  });
  if (rebuild.status !== 0 || !probe()) {
    throw new Error('No se pudo cargar node-pty. Instalá Python 3, Make y un compilador C/C++, verificá el acceso a los headers de Node.js y corré npm run setup:native.');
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

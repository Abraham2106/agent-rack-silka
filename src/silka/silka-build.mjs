// Identity of the Silka build that is running in this process: package
// version plus the git revision of the install tree (null when the install
// is not a git checkout or git is unavailable). Computed once per process
// and stamped on every receipt this process mints (§6.4), so a receipt
// alone says which hub build observed the terminal turn.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const installRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const revisionPattern = /^[0-9a-f]{40}$/;
let cached;

function readVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(installRoot, 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' && pkg.version ? pkg.version.slice(0, 64) : null;
  } catch {
    return null;
  }
}

function readRevision() {
  const r = spawnSync('git', ['-C', installRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  const out = r.status === 0 ? String(r.stdout).trim() : '';
  return revisionPattern.test(out) ? out : null;
}

export function silkaBuildIdentity() {
  cached ??= Object.freeze({ version: readVersion(), revision: readRevision() });
  return cached;
}

// It is charged in each test process (node --test --import): no test writes in the
// real user configuration (~ / .config/silka). Before, the temporary repos of the
// The evidence ended up in the actual record and the hub supervisor was going through hundreds.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Everything that a test file creates in the temporary folder goes in one folder of its own, which leaves
// with its process. Each full run used to leave some 600 folders behind, and sixteen runs almost ten thousand.
const own = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-t-'));
for (const name of ['TEMP', 'TMP', 'TMPDIR']) process.env[name] = own;
process.on('exit', () => {
  try { fs.rmSync(own, { recursive: true, force: true, maxRetries: 3 }); } catch { /* A process still uses it. */ }
});

if (!process.env.SILKA_CONFIG_DIR) {
  process.env.SILKA_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-test-config-'));
}
if (!process.env.SILKA_DATA_DIR) {
  // worktrees live outside the repo (BUG-06); in tests, in a time of their own.
  process.env.SILKA_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-test-data-'));
}

// It is charged in each test process (node --test --import): no test writes in the
// real user configuration (~ / .config/silka). Before, the temporary repos of the
// The evidence ended up in the actual record and the hub supervisor was going through hundreds.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

if (!process.env.SILKA_CONFIG_DIR) {
  process.env.SILKA_CONFIG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-test-config-'));
}
if (!process.env.SILKA_DATA_DIR) {
  // worktrees live outside the repo (BUG-06); in tests, in a time of their own.
  process.env.SILKA_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-test-data-'));
}

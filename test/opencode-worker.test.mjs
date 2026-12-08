import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { matchesOpenCodeLauncher } from '../src/silka/delegation-bridge.mjs';

test('OpenCode requires the exact locally pinned launcher, not a CLI or a plan-mode flag', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-launcher-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const launcher = path.join(directory, 'worker.mjs');
  const source = '// fixture';
  fs.writeFileSync(launcher, source);
  const profile = { launcher, sha256: createHash('sha256').update(source).digest('hex') };
  const agent = { command: process.execPath, args: [launcher], transport: 'claude_stream_json' };
  assert.equal(matchesOpenCodeLauncher(agent, profile), true);
  assert.equal(matchesOpenCodeLauncher(agent, undefined), false);
  assert.equal(matchesOpenCodeLauncher({ ...agent, command: 'opencode' }, profile), false);
  assert.equal(matchesOpenCodeLauncher({ ...agent, args: [launcher, '--agent', 'plan'] }, profile), false);
  fs.appendFileSync(launcher, '\n// changed');
  assert.equal(matchesOpenCodeLauncher(agent, profile), false);
});

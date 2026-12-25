import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { addDescendants, killTracked, signalProcessTree, trackDescendants } from '../src/silka/proc.mjs';

test('a program whose dead parent had the number of an agent is not a child of that agent', () => {
  const [agent, tool, desktop, orphan] = [100, 101, 200, 102];
  const known = new Map([[agent, 5000]]);
  addDescendants([
    { pid: agent, ppid: 1, born: 5000 },
    { pid: tool, ppid: agent, born: 5100 },
    { pid: desktop, ppid: agent, born: 1000 },
    { pid: 201, ppid: desktop, born: 6000 },
  ], known);
  assert.deepEqual([...known.keys()], [agent, tool]);
  // The tool ended. What it left is still ours, until another program takes its number.
  addDescendants([{ pid: orphan, ppid: tool, born: 5200 }], known);
  assert.equal(known.has(orphan), true);
  addDescendants([{ pid: tool, ppid: 1, born: 9000 }, { pid: 300, ppid: tool, born: 9100 }], known);
  assert.equal(known.has(300), false);
});

const wait = (code = '') => spawn(process.execPath, ['-e', code + ';setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const gone = async pid => { for (let i = 0; i < 100 && alive(pid); i++) await new Promise(resolve => setTimeout(resolve, 100)); return !alive(pid); };

test('a tree closes with its children, and a number that changed owner is left alone', { skip: process.platform !== 'win32' }, async t => {
  const parent = wait("const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']); console.log(c.pid)");
  const other = wait();
  t.after(() => { parent.kill(); other.kill(); });
  const child = Number(String((await once(parent.stdout, 'data'))[0]));
  const tracker = trackDescendants(parent.pid, { intervalMs: 500 });
  for (let i = 0; i < 100 && !tracker.seen.has(child); i++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(tracker.seen.has(child));
  parent.kill();
  assert.ok(await gone(parent.pid));
  tracker.seen.set(other.pid, 1);
  killTracked(tracker);
  assert.ok(await gone(child), 'the orphan is closed');
  assert.ok(alive(other.pid), 'another process with a tracked number is not');
  signalProcessTree(other.pid, { force: true });
  assert.ok(await gone(other.pid));
});

test('many agents share one reading of the processes, and another takes over when that one ends', { skip: process.platform !== 'win32' }, async t => {
  const own = Number(process.pid), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-table-')), file = path.join(dir, 'process-table.json');
  // Each one is a process of its own, like the shim of an agent, and says when it saw itself in a table.
  const code = `import { trackDescendants } from ${JSON.stringify(new URL('../src/silka/proc.mjs', import.meta.url).href)};
    const t = trackDescendants(process.pid, { intervalMs: 300 }); const i = setInterval(() => { if (t.seen.has(process.pid)) { console.log('seen'); clearInterval(i); } }, 50); setInterval(() => {}, 1000)`;
  const agents = [1, 2, 3].map(() => spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, SILKA_CONFIG_DIR: dir }, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true }));
  t.after(() => { for (const a of agents) a.kill(); });
  await Promise.all(agents.map(a => once(a.stdout, 'data')));
  const last = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return undefined; } };
  // On a full machine a table counts as fresh for up to 30 seconds, and only then another one takes over.
  const until = async ok => { for (let i = 0; i < 380; i++) { const v = last(); if (v && ok(v)) return v; await new Promise(resolve => setTimeout(resolve, 100)); } return assert.fail('no such table'); };
  // Who asks is one of them, and the others have no PowerShell of their own.
  const shellsOf = v => v.table.filter(row => agents.some(a => a.pid === row.ppid));
  const settled = await until(v => shellsOf(v).length === 1 && shellsOf(v)[0].ppid === v.by);
  const { table, by } = await until(v => v.at > settled.at + 1500);
  const shells = shellsOf({ table });
  assert.equal(shells.length, 1, 'it stays at one PowerShell for three agents');
  assert.ok(table.some(row => row.pid === own));
  assert.equal(by, settled.by);
  agents.find(a => a.pid === by)?.kill();
  await until(v => v.by !== by);
  assert.ok(await gone(shells[0].pid), 'its PowerShell ended with it');
});

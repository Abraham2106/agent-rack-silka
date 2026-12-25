import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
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

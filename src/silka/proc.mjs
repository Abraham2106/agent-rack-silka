import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { silkaConfigDir } from './paths.mjs';

/**
 * Windows never clears the parent of an orphan and gives the number of a finished process to a new one.
 * So a parent number alone can point at a program of the user, such as the desktop (explorer.exe), whose own
 * parent ended long ago. A process counts as a child only when it was born after its parent, and it is
 * closed only while the same process still has the number. Births are in milliseconds.
 * @typedef {{ pid: number, ppid: number, born: number }} ProcessRow
 * @typedef {{ seen: Map<number, number>, stop: () => void }} DescendantTracker
 */

const BORN = '([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds()';
/** @param {string} script @param {(error: Error | null, stdout: string) => void} done */
const powershell = (script, done) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
  { windowsHide: true, timeout: 15_000 }, (error, stdout) => done(error, String(stdout)));

/**
 * Adds to `known` (number to birth) every descendant in the table.
 * @param {readonly ProcessRow[]} table @param {Map<number, number>} known @returns {void}
 */
export function addDescendants(table, known) {
  const now = new Map(table.map(row => [row.pid, row.born]));
  const queue = [...known.keys()];
  for (let pid = queue.shift(); pid !== undefined; pid = queue.shift()) {
    const born = /** @type {number} */ (known.get(pid));
    // Somebody else has this number now, so its children are not ours.
    if ((now.get(pid) ?? born) !== born) continue;
    for (const row of table) {
      if (row.ppid !== pid || row.born < born || known.get(row.pid) === row.born) continue;
      known.set(row.pid, row.born);
      queue.push(row.pid);
    }
  }
}

/**
 * One table of processes for all the agents of this configuration. Each reading in a PowerShell of its own took a second of
 * a processor, every 2.5 seconds and for each agent. Now one of them asks a PowerShell that stays open and leaves the
 * answer in a file, and the others read the file. When that one ends, the next that finds the file old takes its place.
 * @param {number} intervalMs
 */
function processTable(intervalMs) {
  const file = path.join(silkaConfigDir(), 'process-table.json');
  /** @type {import('node:child_process').ChildProcessByStdio<import('node:stream').Writable, import('node:stream').Readable, null> | undefined} */
  let shell;
  let text = '';
  /** @type {{ at: number, done: (table: ProcessRow[]) => void } | undefined} */
  let asked;
  const close = () => { shell?.stdin.destroy(); shell = undefined; asked = undefined; text = ''; };
  /** What another agent left there lately. @returns {{ at: number, by: number, table: ProcessRow[] } | undefined} */
  const others = () => {
    try {
      const last = JSON.parse(fs.readFileSync(file, 'utf8'));
      // On a busy machine a reading takes seconds. More readings at once would only make it slower.
      const late = Math.max(intervalMs * 2, 3000) + 3 * (Number(last.took) || 0);
      return last.by !== process.pid && Date.now() - last.at < Math.min(late, 30_000) && Array.isArray(last.table) ? last : undefined;
    } catch { return undefined; }
  };
  const open = () => {
    // It ends by itself when nobody holds its input, also if this process is killed.
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `while ($null -ne [Console]::In.ReadLine()) {
Get-CimInstance -Query 'select ProcessId,ParentProcessId,CreationDate from Win32_Process' | Where-Object CreationDate | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $(${BORN})" }
'end' }`], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    shell = child;
    child.on('error', () => { if (shell === child) close(); });
    child.on('exit', () => { if (shell === child) close(); });
    child.stdin.on('error', () => {});
    child.unref();
    /** @type {{ unref?: () => void }} */ (child.stdin).unref?.();
    /** @type {{ unref?: () => void }} */ (child.stdout).unref?.();
    child.stdout.on('data', chunk => {
      if (shell !== child) return;
      text += chunk;
      if (!/^end\r?\n/m.test(text) || !asked) return;
      const { at, done } = asked, table = text.split(/\r?\n/).map(line => line.trim().split(/\s+/).map(Number))
        .filter(([pid]) => pid).map(([pid = 0, ppid = 0, born = 0]) => ({ pid, ppid, born }));
      text = '';
      asked = undefined;
      done(table);
      // Two that ask in step never see the table of the other in `read`, only here. The one with the lower number stays.
      if ((others()?.by ?? Infinity) < process.pid) { close(); return; }
      try {
        fs.writeFileSync(`${file}.${process.pid}`, JSON.stringify({ at, took: Date.now() - at, by: process.pid, table }));
        fs.renameSync(`${file}.${process.pid}`, file);
      } catch { /* Somebody is reading it. The next one replaces it. */ }
    });
  };
  return {
    close,
    /** @param {number} after a table that is older says nothing about this agent @param {(table: ProcessRow[]) => void} done */
    read(after, done) {
      const last = others();
      if (last && (!shell || last.by < process.pid)) {
        close();
        if (last.at >= after) done(last.table);
        return;
      }
      if (asked && Date.now() - asked.at > 15_000) close();
      if (asked) return;
      if (!shell) open();
      asked = { at: Date.now(), done };
      shell?.stdin.write('\n');
    },
  };
}

/**
 * Windows: `start /b` and similar leave the tree when their parent dies. While the agent runs, write down
 * each descendant that appears, to close the orphans at the end. In macOS/Linux the process group is enough.
 * @param {number | undefined} rootPid @param {{ intervalMs?: number }} [opts] @returns {DescendantTracker}
 */
export function trackDescendants(rootPid, { intervalMs = 2500 } = {}) {
  /** @type {Map<number, number>} */
  const seen = new Map();
  const root = Number(rootPid);
  if (process.platform !== 'win32' || !root) return { seen, stop() {} };
  const started = Date.now();
  const processes = processTable(intervalMs);
  const poll = () => processes.read(started, table => {
    // The caller has just started the root. If it already ended, its children are still younger than this.
    if (!seen.has(root)) seen.set(root, table.find(row => row.pid === root && Math.abs(row.born - started) < 5000)?.born ?? started - 1000);
    addDescendants(table, seen);
  });
  poll();
  const timer = setInterval(poll, intervalMs);
  timer.unref?.();
  return { seen, stop() { clearInterval(timer); processes.close(); } };
}

/**
 * Closes these processes and what hangs from them. A birth of 0 accepts whoever has the number now.
 * @param {ReadonlyMap<number, number>} targets @returns {void}
 */
function closeTrees(targets) {
  const list = [...targets].map(([pid, born]) => `${pid}=${born}`).join(';');
  powershell(`$ErrorActionPreference = 'SilentlyContinue'
$want = @{${list}}
$all = @(Get-CimInstance Win32_Process | Where-Object CreationDate)
$tree = @($all | Where-Object { $want.ContainsKey([int]$_.ProcessId) -and $want[[int]$_.ProcessId] -in 0, ${BORN} })
for ($i = 0; $i -lt $tree.Count; $i++) {
  $parent = $tree[$i]
  $tree += @($all | Where-Object { $_.ParentProcessId -eq $parent.ProcessId -and $_.CreationDate -ge $parent.CreationDate -and $tree.ProcessId -notcontains $_.ProcessId })
}
$tree | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
exit 0`, () => {});
}

/**
 * Force-kills the tracked processes that are still alive.
 * @param {DescendantTracker} tracker @returns {void}
 */
export function killTracked(tracker) {
  tracker.stop();
  const alive = [...tracker.seen].filter(([pid]) => { try { process.kill(pid, 0); return true; } catch { return false; } });
  if (alive.length) closeTrees(new Map(alive));
}

/**
 * Kill the process and its children. Call it only while the process is alive: afterwards Windows may have
 * given its number to another one.
 * @param {number | undefined} pid @param {{ force?: boolean }} [opts] @returns {void}
 */
export function signalProcessTree(pid, { force = false } = {}) {
  const id = Number(pid);
  if (!Number.isInteger(id) || id <= 0) return;
  if (process.platform === 'win32') {
    if (force) closeTrees(new Map([[id, 0]]));
    else execFile('taskkill', ['/PID', String(id)], { windowsHide: true }, () => {});
    return;
  }
  const signal = force ? 'SIGKILL' : 'SIGTERM';
  try {
    process.kill(-id, signal);
  } catch {
    try { process.kill(id, signal); } catch { /* It's over. */ }
  }
}

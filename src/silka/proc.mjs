import { execFile } from 'node:child_process';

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
  const poll = () => powershell(`Get-CimInstance Win32_Process | Where-Object CreationDate | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $(${BORN})" }`, (error, stdout) => {
    if (error) return;
    const table = stdout.split(/\r?\n/).map(line => line.trim().split(/\s+/).map(Number))
      .filter(([pid]) => pid).map(([pid = 0, ppid = 0, born = 0]) => ({ pid, ppid, born }));
    // The caller has just started the root. If it already ended, its children are still younger than this.
    if (!seen.has(root)) seen.set(root, table.find(row => row.pid === root && Math.abs(row.born - started) < 5000)?.born ?? started - 1000);
    addDescendants(table, seen);
  });
  poll();
  const timer = setInterval(poll, intervalMs);
  timer.unref?.();
  return { seen, stop() { clearInterval(timer); } };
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

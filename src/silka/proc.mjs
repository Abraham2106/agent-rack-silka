import { execFile } from 'node:child_process';

/**
 * @typedef {{ seen: Set<number>, stop: () => void }} DescendantTracker
 */

/**
 * Windows: `start /b` and similar processes that stop hanging from the tree in
 * as long as his father dies, and `taskkill /T` no longer reaches them, while the agent runs,
 * we write down each descendant that appears (I survey each `intervalMs`); at the end of the
 * They also kill those who were orphaned. In macOS/Linux the group of processes is enough.
 * @param {number | undefined} rootPid
 * @param {{ intervalMs?: number }} [opts]
 * @returns {DescendantTracker}
 */
export function trackDescendants(rootPid, { intervalMs = 2500 } = {}) {
  /** @type {Set<number>} */
  const seen = new Set();
  if (process.platform !== 'win32' || !Number(rootPid)) return { seen, stop() {} };
  const poll = () => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }'],
    { windowsHide: true, timeout: 8000 }, (error, stdout) => {
      if (error) return;
      /** @type {Map<number | undefined, number[]>} */
      const children = new Map();
      for (const line of String(stdout).split(/\r?\n/)) {
        const [pid, ppid] = line.trim().split(/\s+/).map(Number);
        if (!pid) continue;
        let kids = children.get(ppid);
        if (!kids) { kids = []; children.set(ppid, kids); }
        kids.push(pid);
      }
      // From the root and from every pid already seen (their children remain ours even if the father dies).
      const queue = [Number(rootPid), ...seen];
      while (queue.length) {
        for (const kid of children.get(queue.shift()) ?? []) {
          if (!seen.has(kid)) { seen.add(kid); queue.push(kid); }
        }
      }
    });
  };
  poll();
  const timer = setInterval(poll, intervalMs);
  timer.unref?.();
  return { seen, stop() { clearInterval(timer); } };
}

/**
 * Force-kills tracked PIDs that are still alive.
 * @param {DescendantTracker} tracker
 * @returns {void}
 */
export function killTracked(tracker) {
  tracker.stop();
  for (const pid of tracker.seen) {
    try { process.kill(pid, 0); } catch { continue; }
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
  }
}

/**
 * Kill the process and its children. In Windows, taskkill / T; with force, also / F.
 * @param {number | undefined} pid
 * @param {{ force?: boolean }} [opts]
 * @returns {void}
 */
export function signalProcessTree(pid, { force = false } = {}) {
  const id = Number(pid);
  if (!Number.isInteger(id) || id <= 0) return;
  if (process.platform === 'win32') {
    const args = ['/PID', String(id), '/T'];
    if (force) args.push('/F');
    execFile('taskkill', args, { windowsHide: true }, () => {});
    return;
  }
  const signal = force ? 'SIGKILL' : 'SIGTERM';
  try {
    process.kill(-id, signal);
  } catch {
    try { process.kill(id, signal); } catch { /* It's over. */ }
  }
}

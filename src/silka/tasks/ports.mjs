import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readJsonRetry, withFileLock, writeAtomic } from '../lock.mjs';

/**
 * @typedef {{ allocated: Record<string, number[]>, next: number }} PortsData
 */

/**
 * @param {string} repoRoot
 * @returns {string}
 */
function portsFile(repoRoot) {
  return path.join(repoRoot, '.silka', 'ports.json');
}

/**
 * @param {string} repoRoot
 * @returns {string}
 */
function portsLock(repoRoot) {
  return `${portsFile(repoRoot)}.lock`;
}

/**
 * @param {string} repoRoot
 * @returns {PortsData}
 */
function readPorts(repoRoot) {
  const data = readJsonRetry(portsFile(repoRoot), { retries: 1 });
  return data ?? { allocated: {}, next: 19000 };
}

/**
 * @param {string} repoRoot
 * @param {PortsData} data
 * @returns {void}
 */
function writePorts(repoRoot, data) {
  writeAtomic(portsFile(repoRoot), `${JSON.stringify(data, null, 2)}\n`);
}

const FIRST_PORT = 19000;
const LAST_PORT = 65500;
const MAX_PROBE_ROUNDS = 40;

/**
 * Are all these ports free at 127.0.0.1 and all interfaces? It is checked in a
 * process aside (synchronous, like the rest of the assignment). A port occupied by a server
 * This matters: on Windows, listening on all
 * interfaces does not detect a server listening only on 127.0.0.1 (and vice versa).
 */
/**
 * @param {readonly number[]} ports
 * @returns {boolean}
 */
export function portsAreFree(ports) {
  if (!ports.length) return true;
  const code = `
    const net = require('net');
    const ports = process.argv.slice(1).map(Number);
    const hosts = [undefined, '127.0.0.1'];
    const jobs = [];
    for (const p of ports) for (const h of hosts) jobs.push([p, h]);
    let i = 0;
    const next = () => {
      if (i >= jobs.length) process.exit(0);
      const [port, host] = jobs[i];
      const s = net.createServer();
      s.once('error', () => process.exit(1));
      const opts = host ? { port, host, exclusive: true } : { port, exclusive: true };
      s.listen(opts, () => s.close(() => { i += 1; next(); }));
    };
    next();`;
  const r = spawnSync(process.execPath, ['-e', code, ...ports.map(String)], { timeout: 15_000, windowsHide: true });
  return r.status === 0;
}

/**
 * Allocation of a CONTIGUO range of `count` ports to a task, under lock (D-08, FR-TK-09 y
 * FR-TK-14). Book the block in `ports.json` before checking: thus two tasks that ask the
 * If any port in the block is occupied outside Silka, the block will be
 * is released and the next one is sought.
 */
/**
 * @param {string} repoRoot
 * @param {string} taskId
 * @param {number} count
 * @param {{ probe?: (ports: number[]) => boolean }} [options]
 * @returns {number[]}
 */
export function allocatePorts(repoRoot, taskId, count, { probe = portsAreFree } = {}) {
  if (!count) return [];
  for (let round = 0; round < MAX_PROBE_ROUNDS; round += 1) {
    /** @type {number[]} */
    const block = withFileLock(portsLock(repoRoot), () => {
      const data = readPorts(repoRoot);
      data.allocated = data.allocated || {};
      const used = new Set(Object.values(data.allocated).flat());
      let start = Number(data.next) || FIRST_PORT;
      if (start < FIRST_PORT || start > LAST_PORT) start = FIRST_PORT;
      let found = null;
      for (let attempt = 0; attempt < 2 && !found; attempt += 1) {
        let run = [];
        let cursor = attempt === 0 ? start : FIRST_PORT;
        const limit = attempt === 0 ? LAST_PORT : start;
        for (; cursor < limit; cursor += 1) {
          if (used.has(cursor)) { run = []; continue; }
          run.push(cursor);
          if (run.length === count) { found = run; break; }
        }
      }
      if (!found) throw new Error('Could not assign the requested ports');
      data.allocated[taskId] = found;
      data.next = (found[found.length - 1] ?? FIRST_PORT) + 1;
      writePorts(repoRoot, data);
      return found;
    });
    if (probe(block)) return block;
    // Busy outside Silka: the block is released and still sought after.
    withFileLock(portsLock(repoRoot), () => {
      const data = readPorts(repoRoot);
      if (data.allocated?.[taskId]) delete data.allocated[taskId];
      data.next = (block[block.length - 1] ?? FIRST_PORT) + 1;
      writePorts(repoRoot, data);
    });
  }
  throw new Error(`I did not find a free range of ${count} ports after ${MAX_PROBE_ROUNDS} attempts`);
}

/**
 * @param {string} repoRoot
 * @param {string} taskId
 * @returns {void}
 */
export function releasePorts(repoRoot, taskId) {
  withFileLock(portsLock(repoRoot), () => {
    const data = readPorts(repoRoot);
    if (!data.allocated?.[taskId]) return;
    delete data.allocated[taskId];
    writePorts(repoRoot, data);
  });
}

/**
 * @param {readonly number[] | null | undefined} ports
 * @returns {Record<string, string>}
 */
export function portsEnv(ports) {
  /** @type {Record<string, string>} */
  const env = {};
  (ports || []).forEach((p, i) => {
    env[`SILKA_PORT_${i + 1}`] = String(p);
  });
  return env;
}
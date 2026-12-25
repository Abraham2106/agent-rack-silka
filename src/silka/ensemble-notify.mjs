// Takes what needs a person out of this machine, with a command that the operator wrote in the policy (ADR-0040).
import { spawn } from 'node:child_process';
import { harnessFreeEnv } from './hub-config.mjs';
import { usageWait } from './runs/worker-store.mjs';

/**
 * @typedef {import('./ensemble-supervisor.mjs').Authority} Authority
 * @typedef {import('./hub-authority.mjs').Grant} Grant
 */

const LIMIT_MS = 30000;

/** @param {unknown} command */
export const validCommand = command => Array.isArray(command) && command.length > 0 && command.every(part => typeof part === 'string' && part !== '');

/** The notice goes in the standard input, so no shell reads its words. @param {string[]} command @param {object} notice @returns {Promise<boolean>} */
const run = ([file = '', ...args], notice) => new Promise(resolve => {
  const child = spawn(file, args, { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, timeout: LIMIT_MS, env: harnessFreeEnv() });
  child.once('error', () => resolve(false));
  child.once('close', code => resolve(code === 0));
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify(notice));
});

/** @type {Map<string, { tries:number, at:number }>} the notices this hub is sending or sends again later */
const sending = new Map();

/**
 * One notice at a time, in order, until the command ends with 0. A hub that dies in between sends it again: `id` is the same.
 * @param {unknown} _ctx @param {Authority} authority @param {Grant} grant @returns {Promise<void>|undefined} the send in course
 */
export function tellPerson(_ctx, { runs, notify }, grant) {
  const row = notify && runs.findEnsemble(grant.project);
  const notice = row && runs.wakes.untold(row);
  if (!notice) return undefined;
  const { tries, at } = sending.get(notice.id) ?? { tries: 0, at: 0 };
  if (at > Date.now()) return undefined;
  sending.set(notice.id, { tries: tries + 1, at: Infinity });
  return run(notify, { ...notice, ensemble: row.name, ensembleId: row.id, runId: row.rootRunId }).then(sent => {
    if (sent) {
      runs.wakes.told(row, notice.id);
      sending.delete(notice.id);
    } else {
      sending.set(notice.id, { tries: tries + 1, at: Date.now() + usageWait(tries + 1) });
      console.error('A notice for a person was not sent; the hub tries again', row.id);
    }
  });
}

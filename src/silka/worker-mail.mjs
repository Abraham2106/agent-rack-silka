// A worker whose sandbox cannot touch the journal talks through a folder of its own, and the hub
// answers there (ADR-0035, "The environment of a Codex worker"). The folder says who writes, as the
// worktree does elsewhere: the hub opens it for the sandbox of one worker only.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { silkaConfigDir } from './paths.mjs';

/** The variable that tells a worker where its mailbox is. */
export const MAILBOX = 'SILKA_MAILBOX';
const ASK = /^[a-f0-9-]{36}\.ask$/;
const MAX_BYTES = 16384;
// In one pass of the hub, which looks about every second.
const MAX_ASKS = 10;
const REPLY_MS = 20000;

/** @param {string} taskId */
export const mailbox = taskId => path.join(silkaConfigDir(), 'worker-mail', taskId);

/**
 * The side of the worker.
 * @param {string} box @param {string[]} argv @param {number} [ms] @returns {any} what the hub answered
 */
export function askHub(box, argv, ms = REPLY_MS) {
  const file = path.join(box, randomUUID());
  fs.writeFileSync(file + '.new', JSON.stringify(argv), { flag: 'wx' });
  fs.renameSync(file + '.new', file + '.ask');
  for (const end = performance.now() + ms; performance.now() < end;) {
    if (fs.existsSync(file + '.reply')) {
      const { value, error } = JSON.parse(fs.readFileSync(file + '.reply', 'utf8'));
      fs.rmSync(file + '.reply', { force: true });
      if (error) throw Object.assign(Error(error), { code: 'E_INPUT' });
      return value;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  fs.rmSync(file + '.ask', { force: true });
  throw Error(`the hub did not answer in ${ms / 1000} seconds`);
}

/**
 * The side of the hub. Everything in the folder comes from the worker, so it is read as data, and
 * nothing is written through a name that the worker could have pointed somewhere else.
 * @param {string} box @param {(argv:string[])=>unknown} answer
 */
export function answerMail(box, answer) {
  if (!fs.existsSync(box)) return;
  for (const name of fs.readdirSync(box).filter(n => ASK.test(n)).slice(0, MAX_ASKS)) {
    const file = path.join(box, name);
    let reply;
    try {
      const info = fs.lstatSync(file);
      const text = info.isFile() && info.size <= MAX_BYTES ? fs.readFileSync(file, 'utf8') : '';
      // First, so that a message is never taken twice.
      fs.rmSync(file);
      const argv = JSON.parse(text);
      if (!Array.isArray(argv) || !argv.every(v => typeof v === 'string')) throw Error('not a command');
      reply = { value: answer(argv) };
    } catch (e) {
      if (fs.existsSync(file)) continue;
      const { code, message } = /** @type {{code?:string,message:string}} */ (e);
      reply = { error: code === 'E_INPUT' ? message : 'The hub could not do this. Put what you wanted to say in your final answer.' };
    }
    const to = file.replace(/ask$/, 'reply');
    try {
      fs.writeFileSync(to + '.new', JSON.stringify(reply), { flag: 'wx' });
      fs.renameSync(to + '.new', to);
    } catch (e) { console.error('A worker got no reply', path.basename(box), e instanceof Error ? e.message.slice(0, 120) : 'error'); }
  }
}

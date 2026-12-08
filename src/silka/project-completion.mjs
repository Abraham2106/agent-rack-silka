import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { openCodeSessionId, openCodeMessageId } from './opencode-observer.mjs';
import { withFileLock } from './lock.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const repoPattern = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_.-]{1,100}$/;
const terminal = new Set(['completed', 'failed', 'cancelled']);
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const fail = (message) => new Error(message);

export function parseCompletionArgs([projectSessionId, sessionId, ...args]) {
  const fields = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const [key, value] = [args[i], args[i + 1]];
    if (!['--config', '--repo', '--pr', '--state', '--timeout-ms', '--turn', '--run', '--message'].includes(key)
        || !value || value.startsWith('--') || fields.has(key)) throw fail('E_INPUT: opciones de activación inválidas.');
    fields.set(key, value);
  }
  const profile = fields.get('--config'), repo = fields.get('--repo'), stateFile = fields.get('--state');
  const pr = Number(fields.get('--pr')), timeoutMs = Number(fields.get('--timeout-ms') ?? '1800000');
  const turn = Number(fields.get('--turn') ?? '1');
  const runId = fields.get('--run');
  const messageId = fields.get('--message');
  const validTarget = messageId !== undefined
    ? openCodeSessionId.test(sessionId ?? '') && openCodeMessageId.test(messageId) && !fields.has('--turn') && Boolean(runId)
    : uuid.test(sessionId ?? '');
  if (!uuid.test(projectSessionId ?? '') || !validTarget || !profile || !stateFile
      || !repoPattern.test(repo ?? '') || ['.', '..'].includes(repo.split('/')[1])
      || (runId !== undefined && !uuid.test(runId)) || !positive(pr) || !positive(turn) || !positive(timeoutMs) || timeoutMs > 86_400_000) {
    throw fail('E_INPUT: IDs completos, --config, --repo, --pr y --state válidos son requeridos.');
  }
  return { projectSessionId, sessionId, ...(messageId ? { messageId } : { turn }), profile, ...(runId ? { runId } : {}), repo: repo.toLowerCase(), pr, stateFile: path.resolve(stateFile), timeoutMs };
}

function makeState(file, binding, statuses = terminal) {
  return {
    mutate(fn) {
      return withFileLock(file + '.lock', () => {
        let current;
        try { current = JSON.parse(fs.readFileSync(file, 'utf8')); }
        catch (err) { if (err.code !== 'ENOENT') throw fail('E_STATE: no se pudo leer el registro local.'); }
        if (current && (current.version !== 1 || current.binding !== binding || !uuid.test(current.eventId)
          || !['pending', 'sent'].includes(current.phase) || !statuses.has(current.status)
          || (current.phase === 'sent' && !positive(current.commentId)))) {
          throw fail('E_STATE: registro inválido o ligado a otro turno, sesión o destino.');
        }
        const { value, next } = fn(current);
        if (next) {
          const tmp = file + '.' + randomUUID() + '.tmp';
          try {
            const fd = fs.openSync(tmp, 'wx', 0o600);
            try { fs.writeFileSync(fd, JSON.stringify(next)); fs.fsyncSync(fd); }
            finally { fs.closeSync(fd); }
            fs.renameSync(tmp, file);
          } finally { fs.rmSync(tmp, { force: true }); }
        }
        return value;
      });
    },
  };
}

export function githubCompletionPublisher({ repo, pr }, { exec = promisify(execFile), env = process.env } = {}) {
  const endpoint = `repos/${repo}/issues/${pr}/comments`;
  async function api(...args) {
    try {
      const { stdout } = await exec('gh', ['api', '--hostname', 'github.com', ...args], {
        env: { ...env, GH_PROMPT_DISABLED: '1' }, timeout: 15_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true,
      });
      return JSON.parse(stdout);
    } catch { throw fail('E_GITHUB: operación no confirmada; verificá el acceso local de gh.'); }
  }
  return {
    async checkTarget() {
      const target = await api(`repos/${repo}/pulls/${pr}`);
      if (target?.number !== pr || target?.state !== 'open'
          || target?.base?.repo?.full_name?.toLowerCase() !== repo) {
        throw fail('E_GITHUB: el destino no es el PR abierto indicado.');
      }
    },
    async publish(body) {
      return (await api(endpoint, '--method', 'POST', '-f', 'body=' + body)).id;
    },
    async find(body) {
      const user = await api('user');
      if (typeof user?.login !== 'string' || !user.login) throw fail('E_GITHUB: autor no verificable.');
      const pages = await api(endpoint + '?per_page=100', '--paginate', '--slurp');
      if (!Array.isArray(pages) || pages.some((page) => !Array.isArray(page))) throw fail('E_GITHUB: comentarios inválidos.');
      const matches = pages.flat().filter((c) => c.body === body
        && c.user?.login?.toLowerCase() === user.login.toLowerCase() && positive(c.id));
      if (matches.length > 1) throw fail('E_DELIVERY_UNKNOWN: hay más de un comentario de la prueba.');
      return matches[0]?.id;
    },
  };
}

export async function watchCompletion(opts, { status, publisher, now = Date.now, sleep = delay } = {}) {
  const { projectSessionId, sessionId, turn, messageId, repo, pr, stateFile, timeoutMs, runId } = opts;
  const target = messageId ? { messageId } : { turn };
  const binding = JSON.stringify([projectSessionId, sessionId, messageId ?? turn, repo, pr, ...(runId ? [runId] : [])]);
  const state = makeState(stateFile, binding);
  const existing = state.mutate((value) => ({ value }));
  if (existing?.phase === 'sent') return existing;
  publisher ??= githubCompletionPublisher(opts);
  if (!existing) await publisher.checkTarget?.();
  let connection;
  if (!existing && !status) {
    const { connectProjectClient } = await import('./project-reconnect.mjs');
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => !/^(?:GH|GITHUB)_(?:ENTERPRISE_)?TOKEN$/i.test(key)));
    connection = await connectProjectClient(opts.profile, { env });
  }
  const readStatus = status ?? (() => runId
    ? connection.call('silka_run_observe', { runId, projectSessionId, sessionId, ...target })
    : connection.call('silka_delegation_status', { projectSessionId, sessionId }));

  let current = existing;
  let post = false;
  try {
    const deadline = now() + timeoutMs;
    while (!current) {
      const observed = await readStatus();
      if (runId && observed?.state !== 'pending'
          && (observed?.state !== 'terminal' || !uuid.test(observed.eventId ?? '') || !terminal.has(observed.status))) {
        throw fail('E_STATUS: evento de corrida no verificable.');
      }
      const receipt = runId ? { ...observed, sessionId, turn } : observed;
      if (!runId && (receipt?.sessionId !== sessionId || (receipt.turn != null && !positive(receipt.turn))
        || (receipt.turn ?? 1) > turn || ['unavailable', 'launch-unknown'].includes(receipt.status))) {
        throw fail('E_STATUS: sesión o turno no verificable.');
      }
      if (runId ? receipt.state === 'terminal' : receipt.turn === turn && terminal.has(receipt.status)) {
        const decision = state.mutate((value) => {
          if (value) return { value: { current: value, post: false } };
          const next = { version: 1, binding, phase: 'pending', eventId: runId ? receipt.eventId : randomUUID(), status: receipt.status };
          return { value: { current: next, post: true }, next };
        });
        ({ current, post } = decision);
        break;
      }
      if (now() >= deadline) throw fail('E_TIMEOUT: el turno todavía no terminó.');
      await sleep(Math.min(1000, Math.max(0, deadline - now())));
    }
  } finally { await connection?.close().catch(() => {}); }
  if (current.phase === 'sent') return current;

  return deliverSignal(state, current, post, publisher, 'silka:completed ');
}

export async function publishRunMessage(opts, publisher = githubCompletionPublisher(opts)) {
  const { projectSessionId, runId, eventId, repo, pr, stateFile } = opts;
  if (![projectSessionId, runId, eventId].every((value) => typeof value === 'string' && uuid.test(value))) {
    throw fail('E_INPUT: mensaje de corrida inválido.');
  }
  const binding = JSON.stringify([projectSessionId, runId, eventId, repo, pr, 'message']);
  const state = makeState(stateFile, binding, new Set(['message']));
  const existing = state.mutate((value) => ({ value }));
  if (existing?.phase === 'sent') return existing;
  if (!existing) await publisher.checkTarget?.();
  const { current, post } = state.mutate((value) => {
    if (value) return { value: { current: value, post: false } };
    const next = { version: 1, binding, phase: 'pending', eventId, status: 'message' };
    return { value: { current: next, post: true }, next };
  });
  if (current.phase === 'sent') return current;
  return deliverSignal(state, current, post, publisher, 'silka:message ');
}

async function deliverSignal(state, current, post, publisher, prefix) {
  const signal = prefix + current.eventId;
  const commentId = post ? await publisher.publish(signal) : await publisher.find(signal);
  if (!positive(commentId)) throw fail('E_DELIVERY_UNKNOWN: pendiente sin comprobante; no se reenvió.');
  return state.mutate((value) => {
    if (value?.eventId !== current.eventId || (value.phase === 'sent' && value.commentId !== commentId)) {
      throw fail('E_STATE: el comprobante no corresponde al evento reservado.');
    }
    const next = { ...current, phase: 'sent', commentId };
    return { value: next, next: value.phase === 'sent' ? undefined : next };
  });
}

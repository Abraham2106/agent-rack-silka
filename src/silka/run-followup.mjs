import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { publishRunMessage, watchCompletion } from './project-completion.mjs';
import { silkaConfigDir } from './paths.mjs';
import {
  createJsonlTelemetrySink, resolveTelemetryEmitter, resolveTelemetryFile, telemetryFileFromConfig,
} from './telemetry.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const repository = /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i;
const error = (code, message) => Object.assign(new Error(code + ': ' + message), { code });

export function completionTarget(value) {
  const { projectSessionId, repo, pr, wakeOnMessages = false } = value ?? {};
  if (!value || Object.keys(value).some((key) => !['projectSessionId', 'repo', 'pr', 'wakeOnMessages'].includes(key))
    || typeof projectSessionId !== 'string' || !uuid.test(projectSessionId)
    || typeof repo !== 'string' || !repository.test(repo) || ['.', '..'].includes(repo.split('/')[1])
    || !Number.isSafeInteger(pr) || pr < 1 || typeof wakeOnMessages !== 'boolean') throw error('E_INPUT', 'runCompletion requires an explicit project, repository and PR.');
  return { projectSessionId, repo: repo.toLowerCase(), pr, wakeOnMessages };
}

export async function runFollowupPass({ target, directory, call, publisher, telemetry, now }) {
  const emit = resolveTelemetryEmitter(telemetry, { now });
  const listing = await call('silka_run_followups', {});
  const { target: authorized, targets } = listing;
  if (authorized?.projectSessionId !== target.projectSessionId || authorized?.repo !== target.repo
      || authorized?.pr !== target.pr || Boolean(authorized.wakeOnMessages) !== Boolean(target.wakeOnMessages) || !Array.isArray(targets)) {
    throw error('E_SCOPE', 'The profile target does not match.');
  }
  const results = [];
  for (const row of targets) {
    if (row.projectSessionId !== target.projectSessionId || !/^[a-f0-9]{64}$/.test(row.id)) {
      throw error('E_SCOPE', 'Follow-up record is out of scope.');
    }
    const { id, runId, projectSessionId, sessionId, messageId, turn, eventId } = row;
    const rowStartedAt = emit.enabled ? performance.now() : 0;
    if (eventId) {
      if (!target.wakeOnMessages || !uuid.test(eventId)) throw error('E_SCOPE', 'Message notification is not authorized.');
      try {
        const result = await publishRunMessage({ ...target, runId, eventId, stateFile: path.join(directory, id + '.json'), telemetry, now }, publisher);
        results.push({ id, state: 'sent', eventId, commentId: result.commentId });
      } catch (err) {
        const code = err.code ?? /^E_[A-Z_]+/.exec(err.message ?? '')?.[0] ?? 'E_RUNTIME';
        results.push({ id, state: 'unresolved', code });
        if (emit.enabled) {
          emit('publish.unresolved', { runId, projectSessionId, eventId, followupId: id,
            outcome: 'unresolved', errorCode: code, attributes: { code } }, rowStartedAt);
        }
      }
      continue;
    }
    if (!sessionId) {
      results.push({ id, state: 'unresolved' });
      if (emit.enabled) {
        emit('publish.unresolved', { runId, projectSessionId, followupId: id, outcome: 'unresolved' }, rowStartedAt);
      }
      continue;
    }
    const args = { runId, projectSessionId, sessionId, ...(messageId ? { messageId } : { turn }) };
    const stateFile = path.join(directory, id + '.json');
    try {
      let status;
      // Do not contact GitHub during polling. A reserved delivery must be
      // reconciled even when the original runtime is no longer available.
      if (!fs.existsSync(stateFile)) {
        const observed = await call('silka_run_observe', args);
        if (observed.state === 'pending') { results.push({ id, state: 'pending' }); continue; }
        if (observed.state !== 'terminal') throw error('E_STATUS', 'The turn status could not be verified.');
        status = async () => observed;
      }
      const receipt = await watchCompletion({ ...target, ...args, stateFile, timeoutMs: 1 }, {
        publisher, telemetry, now, status: status ?? (() => call('silka_run_observe', args)),
      });
      results.push({ id, state: 'sent', eventId: receipt.eventId, commentId: receipt.commentId });
    } catch (err) {
      const code = err.code ?? /^E_[A-Z_]+/.exec(err.message ?? '')?.[0] ?? 'E_RUNTIME';
      results.push({ id, state: 'unresolved', code });
      if (emit.enabled) {
        emit('publish.unresolved', { runId, projectSessionId, sessionId,
          ...(messageId ? {} : { turn }), followupId: id, outcome: 'unresolved', errorCode: code,
          attributes: { code, ...(messageId ? { messageId } : {}) } }, rowStartedAt);
      }
    }
  }
  return results;
}

export async function watchRunFollowups(profile, { once = false, telemetry: telemetryOpt, telemetryFile, now } = {}) {
  const config = JSON.parse(fs.readFileSync(profile, 'utf8'));
  const target = completionTarget(config.runCompletion);
  const resolvedFile = telemetryFile ?? telemetryFileFromConfig(config);
  const telemetry = telemetryOpt
    ?? (resolvedFile ? createJsonlTelemetrySink(resolveTelemetryFile(profile, resolvedFile)) : undefined);
  const directory = path.join(silkaConfigDir(), 'persistent-runs', 'delivery');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const { connectProjectClient } = await import('./project-reconnect.mjs');
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(?:GH|GITHUB)_(?:ENTERPRISE_)?TOKEN$/i.test(key)));
  let connection;
  const shown = new Map();
  try {
    do {
      try {
        connection ??= await connectProjectClient(profile, { env });
        const rows = await runFollowupPass({ target, directory, call: connection.call, telemetry, now });
        for (const row of rows) {
          const line = JSON.stringify(row);
          if (shown.get(row.id) !== line) { shown.set(row.id, line); console.log(line); }
        }
      } catch (err) {
        await connection?.close().catch(() => {});
        connection = undefined;
        if (once) throw err;
      }
      if (!once) await delay(1500);
    } while (!once);
  } finally { await connection?.close().catch(() => {}); }
}

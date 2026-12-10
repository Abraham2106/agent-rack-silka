import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { completionTarget, runFollowupPass } from './run-followup.mjs';
import {
  FALLBACK_POLL_MS, RECONNECT_DELAY_MS, createCoalescingWake, createStoreWatchWake,
} from './watch-wake.mjs';
import { silkaConfigDir } from './paths.mjs';
import {
  createJsonlTelemetrySink, resolveTelemetryEmitter, resolveTelemetryFile, telemetryFileFromConfig,
} from './telemetry.mjs';

// Mission supervisor: ONE loop per run advancing a checkpoint sequence from
// durable state alone. No in-memory mission state is carried between passes:
// a fresh instance (or process) re-derives everything from the run inbox,
// follow-up reservations, accepted decisions and delivery records.
//
// State derivation per checkpoint i (in inbox order, checkpoints are
// sequential: cp i+1 launches only after cp i is published + decided):
//   launched   follow-up row for hash([project, {idempotencyKey}]) exists,
//              idempotencyKey = checkpoint key or mission:<runId>:cp:<i>
//   receipt    runtime inbox event whose evidence binds the row's session
//              (ordinal fallback while the session is still unresolved)
//   published  delivery record <directory>/<followupId>.json is phase=sent
//              for that exact receipt event (or the publish pass just ran)
//   decision   inbox decision event with replyTo === receipt eventId
//   verified   injected verify() (last checkpoint only); default requires a
//              completed receipt plus a recorded sha256 artifact hash
//
// Pass -> resulting state (one action per pass; noop is first-class):
//   cp0 not launched / decision accepted -> delegate -> waiting-worker|advanced
//   launched, not published, worker runs -> noop     -> waiting-worker
//   launched, not published, worker done -> publish  -> published
//   published, non-last, no decision    -> noop     -> waiting-decision
//   published, last, verify passes      -> noop     -> complete
//   published, last, verify fails       -> noop     -> needs-correction
// Atomicity comes from the existing claims only: the delegation ledger
// (deterministic idempotency key), the delivery claim in watchCompletion,
// and the one-time decision operation. The supervisor never fabricates a
// decision and never polls Dot; decisions arrive externally via
// silka_run_accept_decision.

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const sha256Hex = /^[0-9a-f]{64}$/;
const keyPattern = /^[A-Za-z0-9_.:-]{1,128}$/;
const aliasPattern = /^[a-z][a-z0-9-]{0,63}$/;
const fail = (code, message) => Object.assign(new Error(message), { code });
const input = () => fail('E_INPUT', 'Invalid mission supervisor arguments.');
const hashOf = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export const missionIdempotencyKey = (runId, index) => `mission:${runId}:cp:${index}`;
// Mirrors persistent-runs registerFollowup: id = hash([projectSessionId, target]).
export const expectedFollowupId = (projectSessionId, idempotencyKey) =>
  hashOf([projectSessionId, { idempotencyKey }]);

function normalizeCheckpoints(runId, checkpoints) {
  if (!Array.isArray(checkpoints) || checkpoints.length < 1 || checkpoints.length > 32) throw input();
  return checkpoints.map((cp, index) => {
    if (!cp || typeof cp !== 'object' || Array.isArray(cp)
        || Object.keys(cp).some((k) => !['workspace', 'role', 'access', 'task', 'acceptance', 'idempotencyKey'].includes(k))) throw input();
    const role = cp.role ?? 'implement';
    const access = cp.access ?? (role === 'review' ? 'read-only' : 'workspace-write');
    if (!['plan', 'implement', 'review'].includes(role)
        || !['read-only', 'workspace-write'].includes(access)
        || (role === 'review' && access !== 'read-only')
        || (cp.workspace !== undefined && (typeof cp.workspace !== 'string' || !aliasPattern.test(cp.workspace)))
        || typeof cp.task !== 'string' || !cp.task.trim() || cp.task.length > 12000
        || typeof cp.acceptance !== 'string' || !cp.acceptance.trim() || cp.acceptance.length > 3000) throw input();
    const idempotencyKey = cp.idempotencyKey ?? missionIdempotencyKey(runId, index);
    if (!keyPattern.test(idempotencyKey)) throw input();
    const fields = { role, access, task: cp.task, acceptance: cp.acceptance, idempotencyKey,
      ...(cp.workspace ? { workspace: cp.workspace } : {}) };
    return { ...fields, delegateFields: fields };
  });
}

export function defaultMissionVerify({ evidence, statusEvidence }) {
  const execution = evidence?.execution;
  if (!execution || execution.status !== 'completed') {
    return { passed: false, reason: 'final receipt is not completed' };
  }
  if (execution.exitCode !== null && execution.exitCode !== undefined && execution.exitCode !== 0) {
    return { passed: false, reason: 'final receipt exit code is not zero' };
  }
  const artifact = [statusEvidence?.verification?.artifact, evidence?.verification?.artifact,
    execution.artifactHash, execution.artifact, evidence?.artifactHash]
    .find((value) => typeof value === 'string' && sha256Hex.test(value));
  if (!artifact) return { passed: false, reason: 'no artifact hash recorded' };
  return { passed: true };
}

function callFromRuns(runs) {
  const routes = {
    silka_run_followups: (args) => runs.followups(args),
    silka_run_observe: (args) => runs.observe(args),
    silka_run_inbox: (args) => runs.inbox(args),
    silka_run_evidence: (args) => runs.evidence(args),
  };
  return async (name, args) => {
    const route = routes[name];
    if (!route) throw fail('E_INPUT', 'Unsupported run call: ' + name);
    return route(args);
  };
}

export function createMissionSupervisor(deps = {}) {
  const { projectSessionId, runId, checkpoints, target, directory, delegate, reserveDelegation,
    publisher, verify, readStatusEvidence, publishPass } = deps;
  if (typeof projectSessionId !== 'string' || !uuid.test(projectSessionId)
      || typeof runId !== 'string' || !uuid.test(runId)
      || typeof delegate !== 'function') throw input();
  const plan = normalizeCheckpoints(runId, checkpoints);
  const call = deps.call ?? (deps.runs ? callFromRuns(deps.runs) : undefined);
  if (typeof call !== 'function') throw input();
  const destination = target === undefined ? undefined : completionTarget(target);
  if (!publishPass && (!destination || typeof directory !== 'string' || !directory)) throw input();
  // Opt-in injected sink (default shared no-op when unset): supervisor.pass
  // events are emitted here, where action/state/duration are already known.
  const emit = resolveTelemetryEmitter(deps.telemetry, { now: deps.now });

  async function snapshot(sentIds = new Set()) {
    const items = [];
    let after;
    for (let page = 0; page < 1000; page += 1) {
      const result = await call('silka_run_inbox', { runId, ...(after ? { after } : {}), limit: 100 });
      if (!Array.isArray(result?.items)) throw fail('E_STATE', 'Run inbox is unavailable.');
      items.push(...result.items);
      if (!result.hasMore) break;
      after = result.nextCursor;
      if (page === 999) throw fail('E_STATE', 'Run inbox is too large.');
    }
    const listing = await call('silka_run_followups', {});
    const rows = (listing?.targets ?? []).filter((row) => row.runId === runId);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const receipts = [];
    for (const item of items) {
      if (item.source !== 'runtime') continue;
      const evidence = await call('silka_run_evidence', { eventId: item.eventId });
      const execution = evidence?.execution;
      receipts.push({ eventId: item.eventId, execution, evidence,
        sessionId: execution?.binding?.sessionId ?? null, status: execution?.status ?? null });
    }
    const decisions = new Map(items.filter((item) => item.decision && item.replyTo)
      .map((item) => [item.replyTo, item]));
    return { items, byId, receipts, decisions, sentIds };
  }

  function derive(snap, index) {
    const cp = plan[index];
    const followupId = expectedFollowupId(projectSessionId, cp.idempotencyKey);
    const row = snap.byId.get(followupId);
    const sessionId = row?.sessionId ?? null;
    const receipt = (sessionId && snap.receipts.find((r) => r.sessionId === sessionId))
      ?? (!sessionId ? snap.receipts[index] : undefined);
    let published = false;
    if (receipt && row) {
      if (snap.sentIds.has(row.id)) published = true;
      else if (directory) {
        try {
          const record = JSON.parse(fs.readFileSync(path.join(directory, row.id + '.json'), 'utf8'));
          published = record?.phase === 'sent' && record?.eventId === receipt.eventId;
        } catch { published = false; }
      }
    }
    return { index, cp, followupId, row: row ?? null, sessionId, receipt: receipt ?? null,
      published, decision: receipt ? snap.decisions.get(receipt.eventId) ?? null : null };
  }

  async function publish() {
    if (publishPass) {
      return publishPass({ target: destination, directory, call, publisher, projectSessionId, runId,
        telemetry: deps.telemetry, now: deps.now });
    }
    return runFollowupPass({ target: destination, directory, call, publisher,
      telemetry: deps.telemetry, now: deps.now });
  }

  async function verifyLast(d) {
    const ctx = {
      projectSessionId, runId, checkpointIndex: d.index, checkpoint: d.cp,
      receiptEventId: d.receipt.eventId, evidence: d.receipt.evidence,
      sessionId: d.sessionId ?? d.receipt.sessionId,
    };
    if (readStatusEvidence) {
      try { ctx.statusEvidence = await readStatusEvidence(ctx); } catch { ctx.statusEvidence = undefined; }
    }
    if (!verify) return defaultMissionVerify(ctx);
    const raw = await verify(ctx);
    if (typeof raw === 'boolean') return { passed: raw, reason: raw ? undefined : 'verification failed' };
    return { passed: raw?.passed === true, reason: raw?.passed === true ? undefined : raw?.reason };
  }

  const base = (d, state, action, extra = {}) => ({
    state, action, runId, projectSessionId, checkpointIndex: d.index,
    followupId: d.followupId, sessionId: d.sessionId,
    ...(d.receipt ? { receiptEventId: d.receipt.eventId } : {}),
    ...extra,
  });

  async function passInner() {
    const snap = await snapshot();
    for (let index = 0; index < plan.length; index += 1) {
      const d = derive(snap, index);
      if (!d.row) {
        const beforeLaunch = reserveDelegation
          ? () => reserveDelegation(runId, projectSessionId, d.cp.idempotencyKey) : undefined;
        const launched = await delegate({ ...d.cp.delegateFields }, beforeLaunch);
        return base(d, index === 0 ? 'waiting-worker' : 'advanced', 'delegate', {
          ...(launched?.sessionId ? { sessionId: launched.sessionId } : {}),
          ...(launched?.reused ? { reused: true } : {}),
        });
      }
      if (!d.published) {
        const rows = await publish();
        const sentIds = new Set((Array.isArray(rows) ? rows : [])
          .filter((row) => row.state === 'sent').map((row) => row.id));
        const next = derive(await snapshot(sentIds), index);
        if (!next.receipt) {
          return base(next, 'waiting-worker', 'noop', { reason: 'worker-running' });
        }
        if (next.published) {
          const row = (Array.isArray(rows) ? rows : []).find((r) => r.id === next.followupId);
          return base(next, 'published', 'publish', {
            ...(row?.commentId ? { commentId: row.commentId } : {}),
            ...(row?.eventId ? { receiptEventId: row.eventId } : {}),
          });
        }
        const row = (Array.isArray(rows) ? rows : []).find((r) => r.id === next.followupId);
        return base(next, 'unpublished', 'noop', {
          reason: 'publish-unresolved', ...(row?.code ? { code: row.code } : {}),
        });
      }
      if (index < plan.length - 1) {
        if (!d.decision) return base(d, 'waiting-decision', 'noop', { reason: 'decision-pending' });
        continue; // settled: the next checkpoint is this pass's business
      }
      const verdict = await verifyLast(d);
      return base(d, verdict.passed ? 'complete' : 'needs-correction', 'noop', {
        verified: verdict.passed, ...(verdict.reason ? { reason: verdict.reason } : {}),
      });
    }
    // Unreachable: the loop always returns at the first unsettled checkpoint
    // or at the last one. Kept as a defensive terminal answer.
    return { state: 'waiting-decision', action: 'noop', runId, projectSessionId, reason: 'decision-pending' };
  }

  // One supervisor.pass event per pass: action + derived state + duration
  // from the already-computed pass result; a throwing pass emits errorCode
  // and rethrows unchanged. Disabled sink: one enabled check, no fields built.
  async function pass() {
    const startedAt = emit.enabled ? performance.now() : 0;
    try {
      const result = await passInner();
      if (emit.enabled) {
        emit('supervisor.pass', { runId, projectSessionId,
          ...(result.sessionId ? { sessionId: result.sessionId } : {}),
          ...(result.receiptEventId ? { eventId: result.receiptEventId } : {}),
          ...(result.followupId ? { followupId: result.followupId } : {}),
          outcome: result.state,
          attributes: { action: result.action, state: result.state,
            ...(result.checkpointIndex != null ? { checkpointIndex: result.checkpointIndex } : {}),
            ...(result.commentId ? { commentId: result.commentId } : {}) } }, startedAt);
      }
      return result;
    } catch (err) {
      if (emit.enabled) {
        emit('supervisor.pass', { runId, projectSessionId, outcome: 'error',
          errorCode: typeof err?.code === 'string' ? err.code : 'E_RUNTIME' }, startedAt);
      }
      throw err;
    }
  }

  // Event-driven watch loop: between passes it waits on a wake gate (idle =
  // zero passes) instead of sleeping a fixed interval. Wake sources, in
  // order: an injected `wake` gate; else this supervisor's own co-located
  // runs instance (deps.runs.subscribe, process-local — see watch-wake.mjs);
  // else nothing. The fallback timeout (fallbackMs, or legacy intervalMs when
  // given, else the labeled 30s safety net) is raced against the gate via
  // injectable `sleep`/`timers`; a fallback pass whose result changed marks
  // watch.fallback_pickup so event-coverage gaps stay visible. `signal`
  // (AbortSignal) stops the loop between passes. Legacy sleep injection
  // still works: a sleep that resolves immediately reads as the fallback.
  async function watch({ once = false, sleep, intervalMs, fallbackMs, wake, timers, signal, onPass, onFallbackPickup, maxPasses = Infinity } = {}) {
    const timeoutMs = fallbackMs ?? intervalMs ?? FALLBACK_POLL_MS;
    if (typeof timeoutMs !== 'number' || Number.isNaN(timeoutMs) || timeoutMs < 0) throw input();
    const wakeGate = wake ?? createCoalescingWake();
    if (typeof wakeGate.wait !== 'function') throw input();
    let unsubscribe;
    if (!wake && typeof deps.runs?.subscribe === 'function') {
      unsubscribe = deps.runs.subscribe(() => wakeGate.notify());
    }
    let result;
    let passes = 0;
    let wakeKind = 'initial';
    let previousJson;
    try {
      do {
        if (signal?.aborted) break;
        wakeGate.clearPending?.();
        result = await pass();
        passes += 1;
        const resultJson = JSON.stringify(result);
        if (wakeKind === 'fallback' && previousJson !== undefined && resultJson !== previousJson) {
          if (emit.enabled) {
            emit('watch.fallback_pickup', { runId, projectSessionId, outcome: 'fallback',
              attributes: { via: 'fallback-poll', state: result.state } });
          }
          onFallbackPickup?.(result);
        }
        previousJson = resultJson;
        if (onPass) await onPass(result);
        if (once || passes >= maxPasses) break;
        if (result.state === 'complete' || result.state === 'needs-correction') break;
        if (signal?.aborted) break;
        wakeKind = await wakeGate.wait({ timeoutMs, sleep, timers, signal });
      } while (wakeKind !== 'aborted');
      return result;
    } finally {
      unsubscribe?.();
    }
  }

  return { pass, watch };
}

export async function superviseMissionPass(deps) {
  return createMissionSupervisor(deps).pass();
}

export function missionFromProfile(config) {
  const mission = config?.mission;
  if (!mission || typeof mission !== 'object' || Array.isArray(mission)
      || Object.keys(mission).some((k) => !['runId', 'checkpoints'].includes(k))
      || typeof mission.runId !== 'string' || !uuid.test(mission.runId)) {
    throw fail('E_INPUT', 'The profile requires mission: {runId, checkpoints}.');
  }
  return mission;
}

// Event-driven mission watcher, same topology as watchRunFollowups: the
// watcher process spawns the bridge child that owns the store, so the wake
// source is fs.watch on the local runs.json (plus the labeled 30s safety-net
// fallback, printed at startup). opts.wake injects a gate for co-located
// use/tests; opts.runsDirectory overrides the watched store directory;
// opts.sleep/intervalMs keep legacy meaning as the fallback timer seam;
// opts.signal stops the loop. Reconnect-on-error and its cadence, terminal
// stops, dedupe logging and --once are unchanged.
export async function watchMission(profile, opts = {}) {
  const config = JSON.parse(fs.readFileSync(profile, 'utf8'));
  const target = completionTarget(config.runCompletion);
  const { runId, checkpoints } = missionFromProfile(config);
  // Telemetry opt-in (unchanged behavior otherwise): an injected sink via
  // opts.telemetry, else a JSONL file from opts.telemetryFile or the profile
  // (telemetryFile / telemetry:{file}, resolved relative to the profile).
  const telemetryFile = opts.telemetryFile ?? telemetryFileFromConfig(config);
  const telemetry = opts.telemetry
    ?? (telemetryFile ? createJsonlTelemetrySink(resolveTelemetryFile(profile, telemetryFile)) : undefined);
  const emit = resolveTelemetryEmitter(telemetry, { now: opts.now });
  const directory = opts.directory ?? path.join(silkaConfigDir(), 'persistent-runs', 'delivery');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const fallbackMs = opts.fallbackMs ?? opts.intervalMs ?? FALLBACK_POLL_MS;
  const reconnectDelayMs = opts.reconnectDelayMs ?? opts.intervalMs ?? RECONNECT_DELAY_MS;
  for (const value of [fallbackMs, reconnectDelayMs]) {
    if (typeof value !== 'number' || Number.isNaN(value) || value < 0) throw input();
  }
  const connect = opts.connect ?? (async () => {
    const env = Object.fromEntries(Object.entries(process.env)
      .filter(([key]) => !/^(?:GH|GITHUB)_(?:ENTERPRISE_)?TOKEN$/i.test(key)));
    const { connectProjectClient } = await import('./project-reconnect.mjs');
    return connectProjectClient(profile, { env });
  });
  let connection;
  const shown = new Map();
  const onPass = async (result) => {
    const line = JSON.stringify(result);
    if (shown.get(result.checkpointIndex) !== line) {
      shown.set(result.checkpointIndex, line);
      (opts.onPass ?? ((r) => console.log(JSON.stringify(r))))(result);
      return true;
    }
    return false;
  };
  const runPass = async () => {
    connection ??= await connect();
    const supervisor = createMissionSupervisor({
      projectSessionId: target.projectSessionId, runId, checkpoints, target, directory,
      call: connection.call, publisher: opts.publisher, verify: opts.verify,
      telemetry, now: opts.now,
      delegate: (args) => connection.call('silka_delegate',
        { projectSessionId: target.projectSessionId, runId, ...args }),
      readStatusEvidence: opts.readStatusEvidence ?? (async ({ sessionId }) => {
        try {
          return await connection.call('silka_delegation_status',
            { projectSessionId: target.projectSessionId, sessionId });
        } catch { return undefined; }
      }),
    });
    return supervisor.pass();
  };
  if (opts.once) {
    try {
      const result = await runPass();
      await onPass(result);
      return result;
    } finally { await connection?.close().catch(() => {}); }
  }
  if (opts.wake !== undefined && (typeof opts.wake?.wait !== 'function' || typeof opts.wake?.notify !== 'function')) throw input();
  let storeWatch = null;
  let wakeGate = opts.wake;
  if (!wakeGate) {
    storeWatch = createStoreWatchWake({
      directory: opts.runsDirectory ?? path.join(silkaConfigDir(), 'persistent-runs'),
      onError: (err) => {
        if (!opts.quiet) console.error(`[silka watch-mission] store watch unavailable (${err?.message ?? err}); safety-net poll every ${fallbackMs}ms`);
      },
    });
    wakeGate = storeWatch.wake;
    if (!opts.quiet && !storeWatch.error) {
      console.error(`[silka watch-mission] event-driven wake via fs.watch on runs.json; safety-net poll every ${fallbackMs}ms (fallback only); reconnect retry every ${reconnectDelayMs}ms on error`);
    }
  } else if (!opts.quiet) {
    console.error(`[silka watch-mission] event-driven wake via injected gate; safety-net poll every ${fallbackMs}ms (fallback only); reconnect retry every ${reconnectDelayMs}ms on error`);
  }
  let wakeKind = 'initial';
  let result;
  try {
    do {
      if (opts.signal?.aborted) break;
      wakeGate.clearPending?.();
      let failed = false;
      try {
        result = await runPass();
        const changed = await onPass(result);
        if (wakeKind === 'fallback' && changed) {
          if (emit.enabled) {
            emit('watch.fallback_pickup', { runId, projectSessionId: target.projectSessionId,
              outcome: 'fallback', attributes: { via: 'fallback-poll', state: result.state } });
          }
          if (opts.onFallbackPickup) opts.onFallbackPickup(result);
          else if (!opts.quiet) console.error('[silka watch-mission] fallback poll picked up work the event wake missed');
        }
        if (result.state === 'complete' || result.state === 'needs-correction') return result;
      } catch {
        failed = true;
        await connection?.close().catch(() => {});
        connection = undefined;
      }
      if (opts.signal?.aborted) break;
      wakeKind = await wakeGate.wait({
        timeoutMs: failed ? reconnectDelayMs : fallbackMs,
        sleep: opts.sleep, timers: opts.timers, signal: opts.signal,
      });
    } while (wakeKind !== 'aborted');
    return result;
  } finally {
    storeWatch?.close();
    await connection?.close().catch(() => {});
  }
}

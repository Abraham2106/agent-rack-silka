import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createStoreWatchWake } from './watch-wake.mjs';
import { claimHubOwnership, releaseHubOwnership } from './hub-owner.mjs';
import { parseDecision, wakePrompt } from './runs/wake-store.mjs';
import { silkaConfigDir } from './paths.mjs';

/**
 * @typedef {NonNullable<ReturnType<typeof import('./hub-authority.mjs').installAuthority>>} Authority
 * @typedef {import('./hub-authority.mjs').Grant} Grant
 * @typedef {import('agent-rack').AgentMCPServerContext} Rack
 */

// About two and a half minutes of backoff before a launch counts as an attempt.
const MAX_LAUNCHES = 10;
// Hub ownership is per port. This record covers the whole configuration directory.
const LEASE = 'coordinator';

/** Counts like Rack's own limit: a settled session holds its slot until the process exits. @param {Rack} ctx */
function full(ctx) {
  const live = ctx.sessionManager.listSessions().filter(s =>
    s.status === 'running' || s.status === 'cancelling' || s.controller.isProcessLive());
  return live.length >= ctx.config.security.maxConcurrentSessions;
}

/** @param {Rack} ctx @param {Authority} authority @param {Grant} grant @param {(point:string)=>void} boundary */
export async function wakeOnce(ctx, authority, grant, boundary) {
  const { runs, launch, guard } = authority;
  const row = runs.findEnsemble(grant.project);
  if (!row || row.id !== grant.id || !grant.coordinator) throw Error('Invalid coordinator registration.');
  const { maxAttempts = 3, timeoutMs = 300000 } = grant.coordinator;
  const store = runs.wakes;
  const state = store.prepare(row);
  const b = state.active;
  if (!b || (state.retryAt ?? 0) > Date.now()) return;
  const receipts = path.join(silkaConfigDir(), 'launch-receipts', 'authority');
  const file = path.join(receipts, b.operation + '.json');
  /** @param {string} code @param {string} [reason] */
  const fail = (code, reason) => {
    const next = store.step(row, b, { fail: code, reason }, maxAttempts);
    if (next.blocked) {
      console.error('Ensemble requires operator review', row.id, next.blocked,
        store.notifies(row) ? '' : '(recorded in the run journal only: this hub has no completion destination)');
    }
  };
  /** @param {string|undefined} id */
  const cancel = id => {
    if (id && ctx.sessionManager.getSession(id)?.status === 'running') ctx.sessionManager.cancelSession(id);
  };
  if (store.halted(row)) {
    if (b.decision) return;
    cancel(b.sessionId ?? (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).sessionId : undefined));
    fail('E_HALTED');
    return;
  }
  if (b.decision) {
    store.step(row, b, { commit: true }, maxAttempts);
    boundary('committed');
    return;
  }
  if (!b.sessionId) {
    boundary('prepared');
    // Wait for a slot before reserving, so that a busy hub costs nothing.
    if (!fs.existsSync(file) && full(ctx)) return;
    const project = JSON.parse(fs.readFileSync(path.join(silkaConfigDir(), 'delegation/shared/projects.json'), 'utf8'))
      .projects.find(/** @param {{id:string}} p */ p => p.id === row.projectSessionId);
    if (!project || project.origin !== 'silka-ensemble') { fail('E_PROJECT'); return; }
    const prompt = wakePrompt(row, state, b);
    const payload = { agent: grant.agent, mode: 'read-only', project: grant.project, workspace: project.root, prompt, operation: b.operation };
    const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    const denied = guard.reserve(grant, b.operation, digest, true);
    if (denied) { fail(denied.code); return; }
    boundary('reserved');
    if (!fs.existsSync(file)) {
      let code = 'no-receipt';
      try { await launch.handler(payload); }
      catch (e) {
        code = 'launch-failed';
        console.error('Coordinator launch failed', grant.id, e instanceof Error ? e.message.slice(0, 120) : 'error');
      }
      // The receipt is durable before the process starts. Without one nothing
      // ran, so the same reserved operation can be tried again for free.
      if (!fs.existsSync(file)) {
        if ((b.launches ?? 0) + 1 < MAX_LAUNCHES) store.step(row, b, { relaunch: true }, maxAttempts);
        else fail(code);
        return;
      }
    }
    boundary('dispatched');
    const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (receipt.version !== 1 || typeof receipt.sessionId !== 'string') { fail('E_RECEIPT'); return; }
    store.step(row, b, { sessionId: receipt.sessionId }, maxAttempts);
    boundary('bound');
    return;
  }
  const session = ctx.sessionManager.getSession(b.sessionId);
  if (!session) { fail('interrupted'); return; }
  const info = session.getInfo();
  // The deadline only applies to a turn that is still going. A finished one is
  // read however late this pass is, for example after the machine slept.
  if (info.status === 'running' || info.status === 'cancelling') {
    if (Date.now() - b.started < timeoutMs && Date.now() < Date.parse(grant.expiresAt)) return;
    cancel(b.sessionId);
    fail('timeout');
    return;
  }
  if (info.status !== 'completed' || session.result?.exitCode !== 0) { fail('failed'); return; }
  let reason = '';
  const decision = parseDecision(info.summary, b.epoch, b.messages.length, why => { reason = why; });
  if (!decision) { fail('invalid-decision', reason); return; }
  store.step(row, b, { decision }, maxAttempts);
  boundary('settled');
}

/** @param {Rack} ctx @param {Authority} authority @param {(point:string)=>void} [boundary] */
export function startEnsembleSupervisor(ctx, authority, boundary = () => {}) {
  const grants = authority.grants.filter(g => g.coordinator);
  if (!grants.length) return () => {};
  // Two hubs would read each other's sessions as interrupted and replace them.
  const claim = claimHubOwnership(LEASE);
  if (!claim.ok) {
    throw Error(`Another hub (pid ${claim.owner.pid}) already coordinates this Silka configuration directory. Stop it or give this hub its own SILKA_CONFIG_DIR.`);
  }
  const watch = createStoreWatchWake({ directory: path.join(silkaConfigDir(), 'persistent-runs') });
  const stop = new AbortController();
  const loop = async () => {
    while (!stop.signal.aborted) {
      for (const g of grants) {
        if (stop.signal.aborted) break;
        try { await wakeOnce(ctx, authority, g, boundary); }
        catch (e) { console.error('Coordinator pass failed', g.id, e instanceof Error ? e.name + ': ' + e.message.slice(0, 120) : 'error'); }
      }
      await watch.wake.wait({ timeoutMs: 1000, signal: stop.signal });
    }
  };
  // Hold the lease until a pass in flight ends, or the next hub would overlap it.
  void loop().finally(() => releaseHubOwnership(LEASE));
  return () => { stop.abort(); watch.close(); };
}

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { answerWorkers, coordinatorAgent, DEFAULT_ACTIVE, ensembleProject, hubIsFull, lookNow, MAX_LAUNCHES, others, outOfUsage, rackTimeout, reportWorkers, startWorkers } from './ensemble-workers.mjs';
import { reportChildren, startChildren } from './ensemble-children.mjs';
import { checkInThread, startCheck } from './ensemble-checks.mjs';
import { tellPerson } from './ensemble-notify.mjs';
import { createCoalescingWake, createStoreWatchWake } from './watch-wake.mjs';
import { claimHubOwnership, releaseHubOwnership } from './hub-owner.mjs';
import { OUT_OF_USAGE, parseDecision, wakePrompt } from './runs/wake-store.mjs';
import { deliveredCommits } from './runs/worker-store.mjs';
import { silkaConfigDir } from './paths.mjs';
import { mailbox } from './worker-mail.mjs';
import { followUp } from './rack-conversations.mjs';
import { redactSecrets } from './redact.mjs';
import { plannedFiles } from './verifier.mjs';

/**
 * @typedef {NonNullable<ReturnType<typeof import('./hub-authority.mjs').installAuthority>>} Authority
 * @typedef {import('./hub-authority.mjs').Grant} Grant
 * @typedef {import('agent-rack').AgentMCPServerContext} Rack
 * @typedef {import('./runs/wake-store.mjs').Ensemble} Ensemble
 * @typedef {{ active?: { sessionId?: string }, workers?: Record<string, {done:boolean}>, reached?: string, closed?: string, blocked?: string }} Known what this module compares of a coordinator
 */

// Hub ownership is per port. This record covers the whole configuration directory.
const LEASE = 'coordinator';

/** What a child spent of its part. @param {Authority} authority @param {string} id */
function turnsOf({ grants, guard }, id) {
  const child = grants.find(g => g.id === id);
  return child ? `${guard.budget(child).tree[0]?.turns} of ${child.maxTurns}` : 'unknown';
}

/** @param {Rack} ctx @param {Authority} authority @param {Grant} grant @param {(point:string)=>void} boundary */
export async function wakeOnce(ctx, authority, grant, boundary) {
  const { runs, launch, guard } = authority;
  const row = runs.findEnsemble(grant.project);
  if (!row || row.id !== grant.id || !grant.coordinator) throw Error('Invalid coordinator registration.');
  const { maxAttempts = 3, timeoutMs = 900000, persist = false, workers, children } = grant.coordinator;
  const store = runs.wakes;
  const state = store.prepare(row, workers && { maxTotal: workers.maxTotal ?? 10000, checker: Boolean(workers.checker), turns: () => guard.budget(grant).remaining,
    ...(children ? { children: { agents: workers.maxActive ?? DEFAULT_ACTIVE, tests: plannedFiles(workers.check), used: id => turnsOf(authority, id) } } : {}),
    canContinue: id => Boolean(followUp(ctx.sessionManager, id)) }, persist ? plannedFiles(workers?.check) : undefined);
  const b = state.active;
  if (!b || (state.retryAt ?? 0) > Date.now()) return;
  const receipts = path.join(silkaConfigDir(), 'launch-receipts', 'authority');
  const file = path.join(receipts, b.operation + '.json');
  /** @param {string} code @param {string} [reason] @param {string} [answer] */
  const fail = (code, reason, answer) => {
    const next = store.step(row, b, { fail: code, reason, answer }, maxAttempts, persist);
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
    if (!fs.existsSync(file) && hubIsFull(ctx)) return;
    const project = ensembleProject(row.projectSessionId);
    if (!project) { fail('E_PROJECT'); return; }
    await others();
    if (store.halted(row)) return;
    const prompt = wakePrompt(row, state, b);
    const payload = { agent: coordinatorAgent(grant), mode: 'read-only', project: grant.project, workspace: project.root, prompt, operation: b.operation };
    const digest = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    const denied = guard.reserve(grant, b.operation, digest);
    if (denied) { fail(denied.code); return; }
    boundary('reserved');
    if (!fs.existsSync(file)) {
      let code = 'no-receipt';
      try { await launch.handler({ ...payload, timeoutSeconds: rackTimeout(timeoutMs) }); }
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
    store.step(row, b, { sessionId: receipt.sessionId, agent: coordinatorAgent(grant) }, maxAttempts);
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
  if (info.status !== 'completed' || session.result?.exitCode !== 0) { fail(outOfUsage(info.summary) ? OUT_OF_USAGE : 'failed'); return; }
  let reason = '';
  const decision = parseDecision(info.summary, b.epoch, b.messages.length, why => { reason = why; }, b.workers, Boolean(state.wakeAt), deliveredCommits(state));
  if (!decision) { fail('invalid-decision', reason, redactSecrets(info.summary ?? '')); return; }
  store.step(row, b, { decision }, maxAttempts);
  boundary('settled');
}

/**
 * What changes outside the journal: a turn that ended and a message of a worker. Without this each one waited
 * for the next look, up to a second later.
 * @param {Rack} ctx @param {boolean} mail @param {(about:string)=>void} notify gets the session or the project @returns {()=>void} stops it
 */
function watchWorkers(ctx, mail, notify) {
  const manager = ctx.sessionManager;
  const trackRun = Reflect.get(Object(manager), 'trackRun');
  if (typeof trackRun === 'function') {
    Reflect.set(manager, 'trackRun', /** @this {unknown} @param {{id:string}} session @param {unknown[]} rest */ function (session, ...rest) {
      const value = trackRun.call(this, session, ...rest);
      Reflect.get(manager, 'runPromises')?.get(session.id)?.finally(() => notify(session.id));
      return value;
    });
  }
  if (!mail) return () => {};
  try {
    const box = path.dirname(mailbox('any'));
    fs.mkdirSync(box, { recursive: true, mode: 0o700 });
    const watcher = fs.watch(box, { recursive: true }, (_event, name) => { if (name === null || name.endsWith('.ask')) notify(name ?? ''); });
    // The look of every second still finds the messages.
    watcher.on('error', () => watcher.close());
    return () => watcher.close();
  } catch { return () => {}; }
}

/**
 * Each ensemble advances at its own pace: a slow one does not hold back the others, and what happens to one
 * wakes only that one.
 * @param {Rack} ctx @param {Authority} authority @param {(point:string, session?:string)=>void} [boundary]
 */
export function startEnsembleSupervisor(ctx, authority, boundary = () => {}) {
  const grants = authority.grants.filter(g => g.coordinator);
  if (!grants.length) return () => {};
  // Two hubs would read each other's sessions as interrupted and replace them.
  const claim = claimHubOwnership(LEASE);
  if (!claim.ok) {
    throw Error(`Another hub (pid ${claim.owner.pid}) already coordinates this Silka configuration directory. Stop it or give this hub its own SILKA_CONFIG_DIR.`);
  }
  const { runs } = authority;
  /** @param {Grant} grant */
  const member = grant => ({ grant, wake: createCoalescingWake(), seen: /** @type {unknown[]} */ ([]), waking: /** @type {Promise<void>|undefined} */ (undefined) });
  const each = grants.map(member);
  /** One at a time for each ensemble. @param {(typeof each)[number]} one */
  const wakeNow = one => one.waking ??= wakeOnce(ctx, authority, one.grant, boundary).finally(() => { one.waking = undefined; });
  const look = () => {
    const { ensembles = {}, coordinators = {}, runs: all } = runs.peek();
    return { ensembles: /** @type {Record<string, Ensemble|undefined>} */ (ensembles), coordinators: /** @type {Record<string, Known|undefined>} */ (coordinators), all };
  };
  /** Wakes the ensembles whose part of the journal is not what it was. */
  const journalChanged = () => {
    const db = look();
    for (const one of each) {
      const row = db.ensembles[one.grant.project];
      const now = row ? [row, db.coordinators[row.id], db.all[row.rootRunId]] : [];
      if (now.length === one.seen.length && now.every((part, i) => part === one.seen[i])) continue;
      one.seen = now;
      one.wake.notify();
      const state = row && db.coordinators[row.id];
      // Its parent may have something to hear.
      if (one.grant.parentId && (state?.reached || state?.closed || state?.blocked || !state?.active)) each.find(({ grant }) => grant.id === one.grant.parentId)?.wake.notify();
    }
  };
  /** @param {string} about */
  const outside = about => {
    const db = look();
    const mine = each.filter(({ grant }) => {
      const state = db.coordinators[db.ensembles[grant.project]?.id ?? ''];
      return state?.active?.sessionId === about || state?.workers?.[about] || about.startsWith('shared-' + grant.project.replaceAll('-', '').slice(0, 12));
    });
    for (const one of mine.length ? mine : each) {
      if (mine.length) lookNow(ctx, one.grant, about, boundary);
      // Its decision is ready, and this ensemble may be in the middle of a launch.
      if (db.coordinators[db.ensembles[one.grant.project]?.id ?? '']?.active?.sessionId === about) wakeNow(one).catch(() => { /* Its own round tries again and says why. */ });
      one.wake.notify();
    }
  };
  const watch = createStoreWatchWake({ directory: path.join(silkaConfigDir(), 'persistent-runs') });
  const stop = new AbortController();
  // What this hub writes is known at once. The files tell what other processes write.
  const unsubscribe = runs.subscribe?.(journalChanged);
  void (async () => {
    while (!stop.signal.aborted) {
      await watch.wake.wait({ timeoutMs: 1000, signal: stop.signal });
      try { journalChanged(); } catch { /* The look of every second reads it again and says what is wrong. */ }
    }
  })();
  const unwatch = watchWorkers(ctx, grants.some(g => g.allowCodexCommits), outside);
  /** @param {Grant} grant */
  const again = grant => each.find(one => one.grant === grant)?.wake.notify();
  if (authority.hooks) authority.hooks.again = again;
  /** Nobody waits for it: a check takes minutes. @type {(ctx:Rack, authority:Authority, grant:Grant)=>void} */
  const checkNext = (rack, own, grant) => {
    // Its place may also serve another ensemble.
    for (let check; (check = startCheck(own, grant, checkInThread(rack, own)));) void check.finally(() => { for (const { wake } of each) wake.notify(); });
  };
  /** Nobody waits for it either. @type {(ctx:Rack, authority:Authority, grant:Grant)=>void} */
  const tell = (own, all, grant) => void tellPerson(own, all, grant)?.then(() => again(grant))
    .catch(e => { console.error('Notice failed', grant.id, e instanceof Error ? e.message.slice(0, 120) : 'error'); });
  /** @param {(typeof each)[number]} one */
  const loop = async one => {
    const { grant, wake } = one;
    const wakeInTurn = async () => { await one.waking?.catch(() => {}); await wakeNow(one); };
    while (!stop.signal.aborted) {
      // Somebody waits for an answer to a message. Deliveries come next, so that this wake reads them, and new workers last:
      // the coordinator has first call on a free session.
      for (const step of [answerWorkers, reportWorkers, reportChildren, wakeInTurn, startChildren, startWorkers, checkNext, tell]) {
        if (stop.signal.aborted) break;
        try { await step(ctx, authority, grant, boundary); }
        catch (e) { console.error('Coordinator pass failed', step.name, grant.id, e instanceof Error ? e.name + ': ' + e.message.slice(0, 120) : 'error'); }
      }
      if (grant.asked && ended(grant)) { each.splice(each.indexOf(one), 1); return; }
      await wake.wait({ timeoutMs: 1000, signal: stop.signal });
    }
  };
  /** A child that ended, with everything it had running already told. @param {Grant} grant */
  const ended = grant => {
    const state = look().coordinators[grant.id];
    return Boolean(state?.closed && !state.active && Object.values(state.workers ?? {}).every(w => w.done));
  };
  const going = each.map(loop);
  if (authority.hooks) authority.hooks.adopt = grant => {
    const one = member(grant);
    each.push(one);
    going.push(loop(one));
  };
  // Hold the lease until every pass in flight ends, or the next hub would overlap it.
  void (async () => {
    // A child can start while the others end.
    for (let i = 0; i < going.length; i++) await going[i];
    releaseHubOwnership(LEASE);
  })();
  return () => { stop.abort(); unsubscribe?.(); unwatch(); watch.close(); };
}

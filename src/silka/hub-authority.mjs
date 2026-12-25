import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { readShared, wroteShared } from './json-cache.mjs';
import { withFileLock, writeDurableJson } from './lock.mjs';
import { silkaConfigDir, pathsEqual } from './paths.mjs';
import { projectWorktreeExists } from './project-sessions.mjs';
import { createPersistentRuns } from './persistent-runs.mjs';
import { commitAccess, hasWorktreeConfig, installCommitAccess } from './codex-commits.mjs';
import { prepareEnvironment } from './worker-environment.mjs';
import { validPlan } from './ensemble-checks.mjs';
import { validCommand } from './ensemble-notify.mjs';
import { childGrant } from './ensemble-children.mjs';
import { coordinatorAgent, DEFAULT_ACTIVE, ensembleProject, hubIsFull } from './ensemble-workers.mjs';
import { followUp } from './rack-conversations.mjs';
import { continueTool, conversationTool, launchTool, nativePolicy } from './rack-launch-receipts.mjs';
import { evaluateSafetyPolicy } from './safety-policy.mjs';
import { stripSilkaMark } from './mark.mjs';

/**
 * @typedef {{ id:string, project:string, parentId?:string, maxTurns:number, expiresAt:string, agent:string, mode:string, allowCodexCommits?:boolean, asked?:boolean, coordinator?:{children?:{generations:number},agent?:string,maxAttempts?:number,timeoutMs?:number,persist?:boolean,workers?:WorkerGrant} }} Grant
 * @typedef {{ checker?:string, check?:import('./ensemble-checks.mjs').CheckPlan, maxActive?:number, maxTotal?:number, timeoutMs?:number, acceptUnsandboxedAgentWorkspaceWriteRisk?:boolean }} WorkerGrant
 * @typedef {{ owner:string, digest:string, at:string, sessionId?:string }} Reservation
 * @typedef {{ version:1, reservations:Record<string,Reservation>, parents:Record<string,string|null> }} Ledger
 */
const cancelTool = 'silka_internal_cancel';
const resumeTool = 'silka_internal_resume';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
/** @param {string} file */
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
/** @param {unknown} data */
const reply = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });

/**
 * @param {string} dir @param {Grant[]} grants
 * @param {(operation:string)=>boolean} [launched] whether an operation already left a launch receipt
 * @param {(id:string)=>boolean} [ended] whether a child that a coordinator asked for spends nothing more
 */
export function createAuthority(dir, grants, launched = () => false, ended = () => false) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'ledger.json');
  const byId = new Map(grants.map(g => [g.id, g]));
  if (!grants.length || grants.length !== byId.size || new Set(grants.map(g => g.project)).size !== grants.length) {
    throw Error('Expected distinct ensemble and project identities.');
  }
  /** @param {Grant} grant */
  function ancestors(grant) {
    const chain = [grant];
    while (grant.parentId !== undefined) {
      const parent = byId.get(grant.parentId);
      if (!parent || chain.includes(parent)) throw Error('Invalid authority tree.');
      chain.push(parent);
      grant = parent;
    }
    return chain;
  }
  /** @type {Map<string,string>} */
  const credentials = new Map();
  /** @returns {Ledger} */
  const load = () => {
    const db = readShared(file);
    if (db.version !== 1 || !db.parents || typeof db.parents !== 'object' || Array.isArray(db.parents)
      || !db.reservations || typeof db.reservations !== 'object' || Array.isArray(db.reservations)) throw Error('Invalid authority ledger.');
    return db;
  };
  /** @param {Grant[]} added */
  const register = added => withFileLock(file + '.lock', () => {
    /** @type {Ledger} */
    const db = fs.existsSync(file) ? globalThis.structuredClone(load()) : { version: 1, reservations: {}, parents: {} };
    for (const g of added) {
      if (!uuid.test(g.id) || !uuid.test(g.project) || !Number.isSafeInteger(g.maxTurns) || g.maxTurns < 0
        || !Number.isFinite(Date.parse(g.expiresAt)) || !['workspace-write', 'read-only'].includes(g.mode)
        || !g.agent || ![undefined, true, false].includes(g.allowCodexCommits) || (Object.hasOwn(db.parents, g.id) && db.parents[g.id] !== (g.parentId ?? null))) {
        throw Error('Invalid or reparented authority grant.');
      }
      const chain = ancestors(g);
      // One that a coordinator asked for is limited by the generations of its grant.
      if (chain.length > 2 && !g.asked) throw Error('Ensembles allow one generation of children.');
      if (chain.some(parent => (parent.mode === 'read-only' && g.mode !== 'read-only') || (g.allowCodexCommits && !parent.allowCodexCommits))) throw Error('Child access exceeds parent.');
      db.parents[g.id] = g.parentId ?? null;
      const key = path.join(dir, g.id + '.key');
      if (!fs.existsSync(key)) fs.writeFileSync(key, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
      const secret = fs.readFileSync(key, 'utf8');
      if (!/^[a-f0-9]{64}$/.test(secret)) throw Error('Invalid ensemble credential.');
      credentials.set(secret, g.id);
    }
    writeDurableJson(file, db);
  });
  register(grants);
  /** @param {string} tool @param {string} [code] @param {string} [id] */
  function deny(tool, code = 'E_POLICY', id = '') {
    fs.appendFileSync(path.join(dir, 'audit.jsonl'), JSON.stringify({ at: new Date().toISOString(), tool, code, id }) + '\n', { mode: 0o600 });
    return { code };
  }
  /** The turns of each owner, counted once for each state of the ledger. @type {WeakMap<Ledger, Map<string, number>>} */
  const counted = new WeakMap();
  /** @param {Ledger} db @param {Grant} g */
  function usage(db, g) {
    let owners = counted.get(db);
    if (!owners) {
      owners = new Map();
      for (const { owner } of Object.values(db.reservations)) owners.set(owner, (owners.get(owner) ?? 0) + 1);
      counted.set(db, owners);
    }
    let turns = 0;
    const own = owners.get(g.id) ?? 0;
    for (const [owner, count] of owners) {
      let node = owner;
      const seen = new Set();
      while (node) {
        if (seen.has(node) || !Object.hasOwn(db.parents, node)) throw Error('Invalid stored ancestry.');
        seen.add(node);
        if (node === g.id) { turns += count; break; }
        node = db.parents[node] ?? '';
      }
    }
    return { id: g.id, turns, own, children: turns - own, maxTurns: g.maxTurns, expiresAt: g.expiresAt };
  }
  /**
   * What the open children of this grant were given and did not spend yet: nobody else can.
   * @param {Ledger} db @param {Grant} g @param {Grant[]} chain who asks; its own branch spends that part
   */
  const promised = (db, g, chain) => grants.reduce((sum, child) => sum + (child.asked && child.parentId === g.id && !chain.includes(child) && !ended(child.id)
    ? Math.max(0, child.maxTurns - usage(db, child).turns) : 0), 0);
  return {
    deny,
    /** A child that a coordinator asked for, while the hub runs. @param {Grant} g */
    add(g) {
      grants.push(g);
      byId.set(g.id, g);
      register([g]);
    },
    /** @param {unknown} secret @param {unknown} project */
    authenticate(secret, project) {
      const g = typeof secret === 'string' && byId.get(credentials.get(secret) ?? '');
      return g && g.project === project ? g : null;
    },
    /** @param {Grant} g */
    budget(g) {
      const db = load();
      const line = ancestors(g);
      return { tree: line.map(a => usage(db, a)), mode: g.mode, remaining: Math.max(0, Math.min(...line.map(a =>
        Date.parse(a.expiresAt) <= Date.now() ? 0 : a.maxTurns - usage(db, a).turns - promised(db, a, line)))) };
    },
    /** The grant and its descendants, with every operation they reserved. @param {Grant} g */
    family(g) {
      const members = grants.filter(other => ancestors(other).includes(g));
      const owners = new Set(members.map(m => m.id));
      return { members, operations: Object.entries(load().reservations).filter(([, r]) => owners.has(r.owner)).map(([operation]) => operation) };
    },
    /** @param {Grant} g @param {string} operation @param {string} digest */
    reserve(g, operation, digest) {
      return withFileLock(file + '.lock', () => {
        const db = load();
        if (!uuid.test(operation)) return deny('reserve', 'E_INPUT', g.id);
        const old = db.reservations[operation];
        const chain = ancestors(g);
        const expired = chain.some(a => Date.parse(a.expiresAt) <= Date.now());
        if (old) {
          if (old.owner !== g.id || old.digest !== digest) return deny('reserve', 'E_CONFLICT', g.id);
          // Already charged. After expiry a replay may recover a worker, not start one.
          return expired && !launched(operation) ? deny('reserve', 'E_BUDGET_EXHAUSTED', g.id) : null;
        }
        if (expired || chain.some(a => usage(db, a).turns + promised(db, a, chain) >= a.maxTurns)) return deny('reserve', 'E_BUDGET_EXHAUSTED', g.id);
        const next = { ...db, reservations: { ...db.reservations, [operation]: { owner: g.id, digest, at: new Date().toISOString() } } };
        writeDurableJson(file, next);
        wroteShared(file, next);
        return null;
      });
    },
  };
}

/** A typo must not leave a limit at its default. @param {WorkerGrant} workers */
function assertWorkerLimits(workers) {
  /** @type {Record<string, [number, number]>} */
  const ranges = { maxActive: [1, 100000], maxTotal: [1, 1000000], timeoutMs: [1000, 86400000] };
  if (!workers || typeof workers !== 'object' || Array.isArray(workers) || Object.entries(workers).some(([key, value]) => {
    if (key === 'checker') return typeof value !== 'string' || !value;
    if (key === 'check') {
      if (!validPlan(value)) throw Error('Invalid workers.check: tests are .js, .mjs or .cjs files, and every path is relative, with / and without one at the end. See ADR-0035.');
      return false;
    }
    const range = ranges[key];
    return range ? typeof value !== 'number' || !Number.isInteger(value) || value < range[0] || value > range[1]
      : key !== 'acceptUnsandboxedAgentWorkspaceWriteRisk' || typeof value !== 'boolean';
  })) throw Error('Invalid coordinator worker limits.');
}

/** @param {import('agent-rack').AgentMCPServerContext} ctx @param {string} policy */
export function installAuthority(ctx, policy) {
  const base = silkaConfigDir();
  const shared = path.join(base, 'delegation', 'shared');
  /** @type {{ grants:Grant[], notify?:string[] }} */
  const { grants, notify } = read(policy);
  if (notify !== undefined && !validCommand(notify)) throw Error('notify has to be a command: a list with the program and its arguments. See ADR-0040.');
  if (grants.some(grant => grant.asked !== undefined)) throw Error('Only the hub marks the grants that a coordinator asked for.');
  const runs = createPersistentRuns({ directory: path.join(base, 'persistent-runs'), authorize: () => {} });
  /** @param {Grant} grant */
  const ensemble = grant => {
    const row = runs.findEnsemble(grant.project);
    if (!row || row.id !== grant.id) throw Error('Grant does not match the registered ensemble.');
    return row;
  };
  /** The hub's own configuration decides, as a connector's does. @param {Grant} grant @param {string} [agent] */
  const safetyProfile = (grant, agent = grant.agent) => ({ template: ctx.config.agents[agent], executionPolicy: ctx.config.security?.executionPolicy,
    acceptUnsandboxedAgentWorkspaceWriteRisk: grant.coordinator?.workers?.acceptUnsandboxedAgentWorkspaceWriteRisk === true });
  for (const grant of grants) {
    if (grant.allowCodexCommits) {
      const { decision, backend } = evaluateSafetyPolicy({ kind: 'delegate', agent: grant.agent, access: grant.mode }, safetyProfile(grant));
      if (grant.mode !== 'workspace-write' || decision !== 'allow' || backend !== 'codex-sandbox') {
        throw Error('allowCodexCommits is only for Codex workers that write in its sandbox. See ADR-0035.');
      }
      const project = ensembleProject(grant.project);
      if (!project || hasWorktreeConfig(project.root)) {
        throw Error('allowCodexCommits is not safe in a repository with extensions.worktreeConfig. See ADR-0035.');
      }
    }
    if (grant.coordinator !== undefined) {
      const { maxAttempts = 3, timeoutMs = 900000 } = grant.coordinator;
      if (typeof grant.coordinator !== 'object' || Array.isArray(grant.coordinator) || !Number.isInteger(maxAttempts)
        || maxAttempts < 1 || maxAttempts > 10 || !Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 3600000) {
        throw Error('Invalid coordinator limits.');
      }
      const { persist = false, workers, children } = grant.coordinator;
      if (children !== undefined && (!children || Object.keys(children).join() !== 'generations' || !Number.isInteger(children.generations) || children.generations < 1 || children.generations > 10 || !persist)) {
        throw Error('coordinator.children needs generations (1 to 10) and persist: a child ends when its checks pass. See ADR-0039.');
      }
      // Without checks nobody could say that the goal was reached, and it would never rest.
      if (typeof persist !== 'boolean' || (persist && !workers?.check)) throw Error('coordinator.persist needs workers.check, which says when the goal is reached. See ADR-0035.');
      if (!Object.hasOwn(ctx.config.agents, coordinatorAgent(grant))) throw Error('The hub has no such coordinator agent.');
      if (nativePolicy(ctx, coordinatorAgent(grant), 'read-only').refused) throw Error('The coordinator agent cannot enforce read-only.');
      if (grant.coordinator.workers !== undefined) assertWorkerLimits(grant.coordinator.workers);
      if (grant.coordinator.workers !== undefined && (evaluateSafetyPolicy({ kind: 'delegate', agent: grant.agent, access: grant.mode }, safetyProfile(grant)).decision !== 'allow'
        || (grant.mode === 'workspace-write' && ctx.config.security?.executionPolicy === 'read-only'))) {
        throw Error('The hub cannot launch workers with this agent and access. See ADR-0035.');
      }
      const checker = grant.coordinator.workers?.checker;
      if (checker !== undefined && (!Object.hasOwn(ctx.config.agents, checker) || nativePolicy(ctx, checker, 'read-only').refused
        || evaluateSafetyPolicy({ kind: 'delegate', agent: checker, access: 'read-only' }, safetyProfile(grant, checker)).decision !== 'allow')) {
        throw Error('The checker has to be an agent of the hub that can be held to read-only. See ADR-0035.');
      }
    }
    ensemble(grant);
  }
  // What the coordinators asked for before this hub started. One that ended stays only until its parent heard it.
  const journal = () => /** @type {import('./persistent-runs.mjs').PersistentDb} */ (runs.peek());
  const { ensembles = {}, coordinators = {} } = journal();
  for (const parent of grants) for (const row of Object.values(ensembles)) {
    if (row.part && row.parentId === parent.id && parent.coordinator && (!coordinators[row.id]?.closed || coordinators[parent.id]?.workers?.[row.id]?.done === false)) grants.push(childGrant(parent, row));
  }
  /** @param {string} operation */
  const receipt = operation => path.join(base, 'launch-receipts', 'authority', operation + '.json');
  /** @param {string} operation */
  const launched = operation => fs.existsSync(receipt(operation));
  const guard = createAuthority(path.join(base, 'authority'), grants, launched, id => Boolean(journal().coordinators?.[id]?.closed));
  /** Every session that a family started. @param {Grant} g */
  function sessionsOf(g) {
    const { members, operations } = guard.family(g);
    /** @type {Set<string>} */
    const owned = new Set(operations.filter(launched).map(operation => read(receipt(operation)).sessionId));
    for (const { project } of members) {
      const file = path.join(shared, project + '.json');
      if (!fs.existsSync(file)) continue;
      for (const entry of Object.values(read(file).entries)) if (entry.sessionId) owned.add(entry.sessionId);
    }
    return { members, owned };
  }
  /** Stops what an ensemble that ended still runs. Its journal goes on until each one is reported. @param {Grant} g */
  function quiet(g) {
    for (const id of sessionsOf(g).owned) if (ctx.sessionManager.getSession(id)?.status === 'running') ctx.sessionManager.cancelSession(id);
  }
  /**
   * An operator action, so it costs no turn and outlives the grant. Without a session
   * it pauses the family first, or the coordinator would start its turn again. The delegation
   * ledgers name the workers; only the receipts name coordinator turns and workers
   * whose acknowledgement never reached a ledger.
   * @param {Grant} g @param {unknown} sessionId
   */
  function cancel(g, sessionId) {
    if (sessionId !== undefined && typeof sessionId !== 'string') return guard.deny(cancelTool, 'E_INPUT', g.id);
    const { members, owned } = sessionsOf(g);
    if (sessionId !== undefined && !owned.has(sessionId)) return guard.deny(cancelTool, 'E_POLICY', g.id);
    if (sessionId === undefined) for (const member of members) runs.wakes.pause(ensemble(member), g.id, true);
    const cancelling = (sessionId === undefined ? [...owned] : [sessionId])
      .filter(id => ctx.sessionManager.getSession(id)?.status === 'running');
    for (const id of cancelling) ctx.sessionManager.cancelSession(id);
    return { cancelling, ...(sessionId === undefined ? { paused: true } : {}) };
  }
  /** Undoes the pause of this grant and retries what blocked a coordinator. @param {Grant} g */
  function resume(g) {
    for (const member of guard.family(g).members) {
      runs.wakes.pause(ensemble(member), g.id, false);
      runs.wakes.unblock(ensemble(member));
    }
    return { state: runs.wakes.state(ensemble(g)) };
  }
  // A child that joined a paused family is paused with it.
  for (const g of grants) {
    if (runs.wakes.paused(ensemble(g)).includes(g.id)) for (const member of guard.family(g).members) runs.wakes.pause(ensemble(member), g.id, true);
  }
  const launch = ctx.toolMap.get(launchTool);
  const send = ctx.toolMap.get(continueTool);
  const conversation = ctx.toolMap.get(conversationTool);
  if (!launch || !send || !conversation) throw Error('Missing durable launcher.');
  /** @type {ReturnType<typeof installCommitAccess>} */
  const withCommits = grants.some(grant => grant.allowCodexCommits) ? installCommitAccess(ctx.sessionManager) : (_access, start) => start();
  const allowed = new Set(['agent_server_identity', 'agent_session_status', 'agent_session_list', 'agent_session_logs']);
  for (const [name, tool] of ctx.toolMap) {
    if (allowed.has(name)) continue;
    ctx.toolMap.set(name, { ...tool, handler: async () => ({ ...reply(guard.deny(name)), isError: true }) });
  }
  /**
   * Everything a launch or a follow-up has to pass, whoever asks: a client with
   * its credential or the hub for a coordinator.
   * @param {Grant} g @param {string} name @param {Record<string, unknown>} args
   * @param {number} [timeoutSeconds] Rack's limit for the session. Only the hub sets it.
   * @param {string} [request] what the coordinator asked for with this follow-up
   * @returns {Promise<{content:{type:string,text:string}[]}>}
   */
  const admit = async (g, name, { operation, ...payload }, timeoutSeconds, request) => {
    if (typeof operation !== 'string' || !uuid.test(operation)) return reply(guard.deny(name));
    const ledger = readShared(path.join(shared, g.project + '.json'));
    const sending = name === 'silka_internal_send';
    const entry = Object.values(ledger.entries).find(e => sending
      ? typeof payload.sessionId === 'string' && e.sessionId === payload.sessionId : e.launchOperation === operation);
    const projectRow = readShared(path.join(shared, 'projects.json')).projects.find(/** @param {{id:string}} p */ p => p.id === g.project);
    if (!entry || !projectRow || !projectWorktreeExists(projectRow, entry)
      // Another agent than the one of the grant may only look.
      || (entry.agent !== g.agent && !(entry.agent === g.coordinator?.workers?.checker && entry.access === 'read-only' && !sending))
      || (g.mode === 'read-only' && entry.access !== 'read-only')
      || (!sending && (payload.agent !== entry.agent || payload.mode !== entry.access
        || typeof payload.workspace !== 'string' || !pathsEqual(payload.workspace, entry.worktreePath)
        || typeof payload.prompt !== 'string' || !payload.prompt))) return reply(guard.deny(name, 'E_POLICY', g.id));
    /** @type {import('./codex-commits.mjs').CommitAccess|undefined} */
    let commits;
    // A replay may still recover a worker that already started.
    if (!launched(operation)) {
      if (runs.wakes.halted(ensemble(g))) return reply(guard.deny(name, 'E_HALTED', g.id));
      // The launcher would refuse this too, but only after the turn was charged.
      if (!sending && nativePolicy(ctx, entry.agent, entry.access).refused) return reply(guard.deny(name, 'E_POLICY', g.id));
      if (g.allowCodexCommits && entry.access === 'workspace-write') {
        commits = commitAccess(projectRow.root, String(entry.worktreePath), String(entry.branch));
        if (!commits) return reply(guard.deny(name, 'E_POLICY', g.id));
        commits = prepareEnvironment(commits, String(entry.taskId));
      }
      if (sending && (!followUp(ctx.sessionManager, String(payload.sessionId)) || (!request && hubIsFull(ctx)))) return reply(guard.deny(name, 'E_NOT_READY', g.id));
    }
    const digest = createHash('sha256').update(JSON.stringify([name, g.project, payload.sessionId,
      payload.workspace, payload.agent, payload.mode, payload.model, stripSilkaMark(String(payload.prompt ?? payload.message))])).digest('hex');
    const denied = guard.reserve(g, operation, digest);
    if (denied) return reply(denied);
    if (!sending) return /** @type {Promise<{content:{type:string,text:string}[]}>} */ (withCommits(commits, () => launch.handler({ ...payload, project: g.project, operation, timeoutSeconds })));
    const sent = /** @type {{content:{type:string,text:string}[]}} */ (await withCommits(commits, () => send.handler({ sessionId: payload.sessionId, message: payload.message, project: g.project, operation })));
    // Without this, a hub that dies now would never tell the coordinator about the turn.
    const id = String(payload.sessionId);
    const { turn } = JSON.parse(sent.content[0]?.text ?? '{}');
    const { workers } = runs.wakes;
    if (turn && workers.view(ensemble(g)).workers?.[id]) workers.running(ensemble(g), id, turn, request);
    return sent;
  };
  for (const name of [launchTool, 'silka_internal_send', conversationTool, 'silka_internal_budget', cancelTool, resumeTool]) {
    ctx.toolMap.set(name, { ...launch, name, async handler(args) {
      const { credential, project, ...payload } = args;
      const g = guard.authenticate(credential, project);
      if (!g) return reply(guard.deny(name));
      if (name === 'silka_internal_budget') return reply({ ...guard.budget(g), state: runs.wakes.state(ensemble(g)),
        workers: runs.wakes.workers.summary(ensemble(g)) });
      if (name === cancelTool) return reply(cancel(g, payload.sessionId));
      if (name === resumeTool) return reply(resume(g));
      if (name === conversationTool) return /** @type {Promise<{content:{type:string,text:string}[]}>} */ (conversation.handler(payload));
      return admit(g, name, payload);
    } });
  }
  /** Asks for another look at an ensemble now. @type {{ again?: (grant:Grant) => void, adopt?: (grant:Grant) => void }} */
  const hooks = {};
  /** A child that was just written to the journal starts to live. @param {Grant} grant */
  const adopt = grant => {
    guard.add(grant);
    if (made.has(ctx.config.security)) makeRoom(ctx, grants);
    hooks.adopt?.(grant);
  };
  return { adopt, quiet, runs, guard, grants, launch, launched, admit, ensemble, safetyProfile, hooks, notify };
}

// What the example configuration of Rack writes. It says nothing about these ensembles.
const RACK_DEFAULT_SESSIONS = 5;
/** The configurations whose number is the one of `makeRoom` and not of the operator. @type {WeakSet<object>} */
const made = new WeakSet();

/**
 * The places that the grants need at once. A number that the operator chose for the whole hub still wins.
 * @param {import('agent-rack').AgentMCPServerContext} ctx @param {Grant[]} grants
 */
export function makeRoom(ctx, grants) {
  const { security } = ctx.config;
  if (security.maxConcurrentSessions !== RACK_DEFAULT_SESSIONS && !made.has(security)) return;
  made.add(security);
  // The workers of a child are places of its parent.
  const places = grants.reduce((sum, { coordinator, asked }) => sum + (coordinator ? 1 + (coordinator.workers && !asked ? coordinator.workers.maxActive ?? DEFAULT_ACTIVE : 0) : 0), 0);
  security.maxConcurrentSessions = Math.max(RACK_DEFAULT_SESSIONS, places);
}

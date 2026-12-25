import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { criterionDigest, delegationEvidence, settledVerification } from './evidence.mjs';
import { readShared, wroteShared } from './json-cache.mjs';
import { withFileLock, writeAtomic } from './lock.mjs';
import { redactSecrets } from './redact.mjs';
import { pathKey, pathsEqual } from './paths.mjs';
import { followUpEnvelope, taskEnvelope } from './task-envelope.mjs';
import { tokensReportedOf } from './budget.mjs';

/**
 * @typedef {Error & { code: string }} DelegationError
 * @typedef {'plan'|'implement'|'review'} DelegationRole
 * @typedef {'read-only'|'workspace-write'} DelegationAccess
 * @typedef {{ workspace: string, role: DelegationRole, access: DelegationAccess, task: string, acceptance: string, idempotencyKey: string, harness?: 'opencode', attempt?: number }} DelegationSpec
 * @typedef {{ fingerprint?: string, workspace?: string, root?: string, agent?: string, model?: string, access?: string, status?: string, criterionDigest?: string, launchOperation?: string, followupId?: string, sessionId?: string, launchUnverified?: boolean, worktreePath?: string, taskId?: string, [key: string]: unknown }} DelegationEntry
 * @typedef {{ version: number, entries: Record<string, DelegationEntry> }} LedgerState
 * @typedef {{ summary: string, files: string[], tests: string[], blockers: string[], structured: boolean }} ParsedResult
 * @typedef {{ sessionId?: string, status?: string, agentId?: string, agent?: string, model?: string, exitCode?: number, turnCount?: number, summary?: string, supportsFollowUp?: boolean, followUpMode?: string, reused?: boolean, [key: string]: unknown }} HubInfo
 * @typedef {{ sessionId: string, status: string, agent: string, model?: string, reused: boolean }} LaunchResult
 * @typedef {{ kind: string, agent?: string, access: string, workspace: string, root: string, targetKey: string, followupId?: string, sessionId?: string }} SafetyDescriptor
 * @typedef {{ agent?: string, model?: string, mode: string, workspace: string, prompt: string, [key: string]: unknown }} LaunchPayload
 * @typedef {{ file: string, sharedFile?: string | null, launchPollMs?: number, launchWaitMs?: number, resolveWorkspace: (alias: string) => string, selectAgent: (root: string, roleLabel: string, access: string, harness?: string, attempt?: number) => { agent: string, model?: string }, callHub: (name: string, args: Record<string, unknown>) => Promise<HubInfo>, stamp: (prompt: string) => string, prepareTask?: (key: string) => Record<string, unknown>, taskChanges?: (entry: DelegationEntry) => unknown, validateTask?: (entry: DelegationEntry) => boolean, readVerification?: (sessionId: string) => unknown, artifactIdentity?: (entry: DelegationEntry) => unknown, validateResume?: (entry: DelegationEntry) => void, ensureLaunchReady?: () => Promise<unknown> | unknown, durableLaunch?: (operation: string, payload: LaunchPayload) => Promise<HubInfo>, conversation?: (sessionId: string) => Promise<{ agentId?: string, turnCount?: number } | undefined>, assertVariantSendable?: (followupId: string | undefined) => unknown, resultFormatFor?: (root: string) => string | null | undefined, assertSafetyAllowed?: (descriptor: SafetyDescriptor) => Promise<unknown> | unknown, assertBudgetSpendable?: (followupId: string) => Promise<unknown> | unknown }} DelegationDeps
 * @typedef {{ sessionId: string, status: string, turn?: number, supportsFollowUp?: boolean, followUpMode?: string, nextAction?: string, result?: ParsedResult, finalText?: string, finalTextComplete?: boolean, finalTextRedacted?: boolean, changes?: unknown, evidence?: unknown, settledVerification?: { turn: number, artifact: string, ref: string } }} DelegationStatusResult
 * @typedef {(nextTurn: number, sessionId: string) => Promise<{ followupId?: string, [key: string]: unknown } | null | undefined> | { followupId?: string, [key: string]: unknown } | null | undefined} BeforeSendFn
 * @typedef {() => { followupId?: string, [key: string]: unknown } | null | undefined} BeforeLaunchFn
 * @typedef {{ confirmedSession: (key: string, followupId: string | undefined) => string | null, listTasks: () => Promise<{ tasks: Array<{ taskId: string | null, sessionId: string | null, agent: string | undefined, status: string }>, total: number }>, delegate: (raw: unknown, beforeLaunch?: BeforeLaunchFn, signal?: AbortSignal) => Promise<LaunchResult>, observeRuntime: (args: { sessionId: string }) => Promise<{ sessionId: string, status: string, turn?: number, evidence?: { observed: { exitCode?: number, tokensReported?: number, [key: string]: unknown } } }>, status: (args: { sessionId: string }) => Promise<DelegationStatusResult>, send: (args: { sessionId: string, text: string }, expectedTurn?: number, beforeSend?: BeforeSendFn) => Promise<{ sessionId: string, accepted: boolean }> }} DelegationApi
 */

const aliasPattern = /^[a-z][a-z0-9-]{0,63}$/;
const idPattern = /^[A-Za-z0-9_-]{8,128}$/;
const keyPattern = /^[A-Za-z0-9_.:-]{1,128}$/;
const roles = Object.freeze({ plan: 'planificar', implement: 'implementar', review: 'revisar' });
const accessModes = ['read-only', 'workspace-write'];
const terminal = new Set(['completed', 'failed', 'cancelled']);
/** @type {(code: string, message: string) => DelegationError} */
const fail = (code, message) => Object.assign(new Error(message), { code });
/** @type {(value: unknown) => string} */
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
/** Where the ledger keeps the entry of an idempotency key. @param {string} idempotencyKey */
export const delegationKey = (idempotencyKey) => digest(idempotencyKey);
/** @type {(value: unknown, size: number) => string} */
const safeText = (value, size) => typeof value === 'string' ? redactSecrets(value).replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, size) : '';

/** @param {unknown} raw @param {string[]} keys @returns {void} */
function assertFields(raw, keys) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some((key) => !keys.includes(key))) {
    throw fail('E_INPUT', 'Fields not valid for this operation.');
  }
}

/** @param {unknown} text @param {number} max @returns {string} */
function promptText(text, max) {
  if (typeof text !== 'string' || !text.trim() || text.length > max || redactSecrets(text) !== text) {
    throw fail('E_INPUT', 'Empty text, too long or with a possible credential.');
  }
  return text.trim();
}

/** @param {unknown} raw @returns {DelegationSpec} */
function request(raw) {
  assertFields(raw, ['workspace', 'role', 'task', 'access', 'acceptance', 'idempotencyKey', 'harness', 'attempt']);
  const rawSpec = /** @type {{ workspace?: unknown, role?: unknown, task?: unknown, access?: unknown, acceptance?: unknown, idempotencyKey?: unknown, harness?: unknown, attempt?: unknown, [key: string]: unknown }} */ (raw);
  if (typeof rawSpec.workspace !== 'string' || !aliasPattern.test(rawSpec.workspace)
    || !Object.hasOwn(roles, /** @type {string} */ (rawSpec.role)) || !accessModes.includes(/** @type {string} */ (rawSpec.access))
    || typeof rawSpec.idempotencyKey !== 'string' || !keyPattern.test(rawSpec.idempotencyKey)
    || (rawSpec.harness !== undefined && rawSpec.harness !== 'opencode')
    || (rawSpec.attempt !== undefined && (!Number.isSafeInteger(rawSpec.attempt) || /** @type {number} */ (rawSpec.attempt) < 0))
    || (rawSpec.role === 'review' && rawSpec.access !== 'read-only')) {
    throw fail('E_INPUT', 'Specify a valid alias, role, compatible access level, and idempotency key.');
  }
  // attempt rides the spec only when >0, so attempt-0 fingerprints (and the
  // shared-ledger identity of first delegations) are unchanged.
  return { workspace: /** @type {string} */ (rawSpec.workspace), role: /** @type {DelegationRole} */ (rawSpec.role), access: /** @type {DelegationAccess} */ (rawSpec.access), task: promptText(rawSpec.task, 12000),
    acceptance: promptText(rawSpec.acceptance, 3000), idempotencyKey: /** @type {string} */ (rawSpec.idempotencyKey), ...(rawSpec.harness ? { harness: /** @type {'opencode'} */ (rawSpec.harness) } : {}),
    ...(rawSpec.attempt ? { attempt: /** @type {number} */ (rawSpec.attempt) } : {}) };
}

/** @param {string} file @returns {LedgerState} */
function readLedger(file) {
  try {
    const data = globalThis.structuredClone(readShared(file));
    if (data.version !== 1 || !data.entries || Array.isArray(data.entries) || typeof data.entries !== 'object') {
      throw fail('E_STATE', 'The delegation register is not valid.');
    }
    return data;
  } catch (error) {
    const errObj = /** @type {{ code?: unknown } | null | undefined} */ (error);
    if (errObj?.code === 'ENOENT') return { version: 1, entries: {} };
    throw error;
  }
}

/** @param {unknown} text @returns {ParsedResult} */
function parseResult(text) {
  const raw = typeof text === 'string' ? /** @type {string} */ (text.split(/\n\n### Tool Calls Executed \(\d+\):/)[0]).trim().slice(0, 18000) : '';
  /** @type {(candidate: string) => string} */
  const stripFences = (candidate) => candidate.replace(/^```(?:json)?\s*|\s*```$/gi, '');
  /** @type {(candidate: string) => unknown} */
  const parseCandidate = (candidate) => {
    try { return JSON.parse(stripFences(candidate)); } catch { return undefined; }
  };
  /** @type {(value: unknown) => boolean} */
  const hasSummary = (value) => typeof /** @type {{ summary?: unknown } | null | undefined} */ (value)?.summary === 'string';
  /** @type {(value: unknown) => boolean} */
  const qualifies = (value) => {
    const obj = /** @type {{ files?: unknown, tests?: unknown, blockers?: unknown } | null | undefined} */ (value);
    return hasSummary(value) && Array.isArray(obj?.files) && Array.isArray(obj?.tests) && Array.isArray(obj?.blockers);
  };
  // Prose on adjacent lines around the JSON defeated whole-text and
  // last-paragraph parsing. Scan once for top-level balanced {...} groups
  // (string/escape aware inside a group, so braces in JSON strings do not
  // unbalance it) and try candidates last-to-first, final answer first.
  // Bound: raw is already capped at 18000 chars, groups are disjoint
  // substrings of it, and at most the last 32 groups are parse-attempted.
  /** @type {string[]} */
  const balanced = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];
    if (depth === 0) {
      if (char === '{') { start = index; depth = 1; inString = false; escaped = false; }
      continue;
    }
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) { balanced.push(raw.slice(start, index + 1)); start = -1; }
    }
  }
  const balancedAttempts = balanced.slice(-32).reverse();
  /** @type {unknown} */
  let parsed;
  // Last qualifying object wins: a later non-qualifying object never masks
  // an earlier qualifying one, and structured below still requires the
  // arrays, so prose or partial JSON is never upgraded.
  for (const candidate of balancedAttempts) {
    const value = parseCandidate(candidate);
    if (qualifies(value)) { parsed = value; break; }
  }
  if (!parsed) {
    // Legacy candidates unchanged: whole text, then last paragraph first.
    // A summary-only object keeps supplying the summary (structured false).
    const candidates = [raw, ...raw.split(/\n\n/).reverse()];
    for (const candidate of candidates) {
      const value = parseCandidate(candidate);
      if (hasSummary(value)) { parsed = value; break; }
    }
  }
  if (!parsed) {
    // Embedded summary-only object (no legacy candidate parsed): same
    // summary rule extended to the balanced groups, structured stays false.
    for (const candidate of balancedAttempts) {
      const value = parseCandidate(candidate);
      if (hasSummary(value)) { parsed = value; break; }
    }
  }
  /** @type {(value: unknown, max: number) => string[]} */
  const array = (value, max) => Array.isArray(value) ? value.slice(0, 12).map((item) => safeText(item, max)).filter(Boolean) : [];
  const parsedObj = /** @type {{ summary?: unknown, files?: unknown, tests?: unknown, blockers?: unknown } | null | undefined} */ (parsed);
  return {
    summary: safeText(parsedObj?.summary ?? raw, 1200),
    files: array(parsedObj?.files, 200).filter((file) => !path.posix.isAbsolute(file) && !path.win32.isAbsolute(file)
      && !file.includes(':') && !file.split(/[\\/]+/).some((part) => part === '..' || part === '.git')),
    tests: array(parsedObj?.tests, 300),
    blockers: array(parsedObj?.blockers, 300),
    structured: typeof parsedObj?.summary === 'string' && Array.isArray(parsedObj?.files) && Array.isArray(parsedObj?.tests) && Array.isArray(parsedObj?.blockers),
  };
}

/** @param {number} ms @returns {Promise<void>} */
function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** @param {DelegationEntry} entry @returns {Record<string, unknown>} */
function metadataOf(entry) {
  const { fingerprint, workspace, root, agent, model, status, sessionId, ...metadata } = entry;
  return metadata;
}

/** @param {DelegationDeps} deps @returns {DelegationApi} */
export function createDelegation({ file, sharedFile = null, launchPollMs = 100, launchWaitMs = 10_000,
  resolveWorkspace, selectAgent, callHub, stamp, prepareTask, taskChanges, validateTask, readVerification, artifactIdentity, validateResume, ensureLaunchReady, durableLaunch, conversation, assertVariantSendable, resultFormatFor, assertSafetyAllowed, assertBudgetSpendable }) {
  // Per-run budget guard (COST-BUDGETS): optional host hook consulted like
  // the variant guard — at dispatch (delegate) and before sends — keyed by
  // the delegation's followupId. Absent (every existing host/test) or a
  // followupId-less direct delegation changes nothing.
  if (assertBudgetSpendable !== undefined && typeof assertBudgetSpendable !== 'function') {
    throw new RangeError('assertBudgetSpendable must be a function');
  }
  // Sandbox-safety guard (§7.10): optional host hook (safety-policy.mjs via
  // the bridge) consulted at the last responsible moment — inside dispatch,
  // immediately before agent_session_create/durableLaunch and, for sends,
  // immediately before agent_session_send. Absent (every existing host/test)
  // changes nothing; present, a typed throw aborts before the hub call and
  // clears the launch reservation so the same key stays retryable.
  if (assertSafetyAllowed !== undefined && typeof assertSafetyAllowed !== 'function') {
    throw new RangeError('assertSafetyAllowed must be a function');
  }
  // Self-edit prompt surface (§7.5): an optional host resolver returning the
  // effective result-format override for a workspace root (usually the
  // persistent-runs applied value). Absent/empty keeps the default contract.
  /** @type {(root: string) => { resultFormat?: string }} */
  const envelopeOptionsFor = (root) => {
    if (typeof resultFormatFor !== 'function') return {};
    const value = resultFormatFor(root);
    return typeof value === 'string' && value ? { resultFormat: value } : {};
  };
  if (!Number.isFinite(launchPollMs) || launchPollMs <= 0) throw new RangeError('launchPollMs must be a finite positive number');
  if (!Number.isFinite(launchWaitMs) || launchWaitMs < 0) throw new RangeError('launchWaitMs must be a finite non-negative number');
  /** @type {Map<string, { signature: string, promise: Promise<LaunchResult> }>} */
  const inflight = new Map();
  /** @type {(targetFile: string) => (change: (entries: Record<string, DelegationEntry>) => { value?: unknown, write?: boolean }) => unknown} */
  const ledgerFor = (targetFile) => (change) => {
    fs.mkdirSync(path.dirname(targetFile), { recursive: true, mode: 0o700 });
    return withFileLock(targetFile + '.lock', () => {
      const state = readLedger(targetFile);
      const result = change(state.entries);
      if (result.write) {
        const text = JSON.stringify(state);
        writeAtomic(targetFile, text + '\n');
        wroteShared(targetFile, JSON.parse(text));
      }
      return result.value;
    });
  };
  const ledger = ledgerFor(file);
  const sharedLedger = sharedFile ? ledgerFor(sharedFile) : null;

  // A candidate whose agent was never positively confirmed carries
  // launchUnverified until lookup reports the expected agent; then the
  // flag is cleared in every registry that holds the session.
  /** @type {(targetEntry: DelegationEntry | null | undefined) => void} */
  const clearLaunchUnverifiedFor = (targetEntry) => {
    if (!targetEntry?.launchUnverified) return;
    /** @type {(targetFile: string) => void} */
    const clearIn = (targetFile) => {
      ledgerFor(targetFile)((entries) => {
        const foundKey = Object.keys(entries).find((entryKey) => entries[entryKey]?.sessionId === targetEntry.sessionId);
        const current = foundKey ? entries[foundKey] : null;
        if (current?.launchUnverified) {
          const { launchUnverified: _dropped, ...rest } = current;
          entries[/** @type {string} */ (foundKey)] = rest;
          return { write: true };
        }
        return {};
      });
    };
    clearIn(file);
    if (sharedFile) clearIn(sharedFile);
  };

  /** @param {unknown} args @param {string[]} fields @returns {DelegationEntry} */
  function sessionId(args, fields) {
    assertFields(args, fields);
    const argsObj = /** @type {{ sessionId?: unknown, text?: unknown }} */ (args);
    const id = argsObj.sessionId;
    if (typeof id !== 'string' || !idPattern.test(id)) throw fail('E_INPUT', 'Full sessionId required.');
    const entry = /** @type {DelegationEntry | undefined} */ (ledger((entries) => ({ value: Object.values(entries).find((item) => item.sessionId === id) })));
    if (!entry) throw fail('E_NOT_FOUND', 'The session does not belong to this connector.');
    if (!pathsEqual(resolveWorkspace(/** @type {string} */ (entry.workspace)), entry.root)) throw fail('E_SCOPE', 'The workspace of this session changed.');
    return entry;
  }

  /** @param {string} id @returns {Promise<HubInfo>} */
  async function lookup(id) {
    try {
      const info = await callHub('agent_session_status', { sessionId: id });
      if (info?.sessionId !== id || typeof info.status !== 'string') throw fail('E_HUB', 'Unexpected state response.');
      // A non-zero exit over a completed claim is a failure, whatever the
      // agent said in its summary.
      if (Number.isSafeInteger(info.exitCode) && info.exitCode !== 0 && info.status === 'completed') {
        return { ...info, hubStatus: info.status, status: 'failed' };
      }
      return info;
    } catch (error) {
      const errObj = /** @type {{ code?: unknown } | null | undefined} */ (error);
      if (errObj?.code === 'E_EXPIRED') return { sessionId: id, status: 'unavailable' };
      throw error;
    }
  }

  /** A session the hub forgot and can still continue (ADR-0036). @param {string} id @returns {Promise<HubInfo | undefined>} */
  async function remembered(id) {
    const known = await conversation?.(id).catch(() => undefined);
    return known?.turnCount ? { ...known, sessionId: id, status: 'failed', supportsFollowUp: true } : undefined;
  }

  /**
   * @param {DelegationSpec} spec @param {string} key @param {string | undefined} followupId
   * @returns {Promise<LaunchResult>}
   */
  async function start(spec, key, followupId) {
    const root = resolveWorkspace(spec.workspace);
    const fingerprint = digest([spec, root]);
    // Cross-client registry (direct path only): keyed and fingerprinted
    // without the workspace alias, which differs per client connector, and
    // over the normalized root key so case-separator differences cannot split it.
    const sharedKey = /** @type {string} */ (sharedFile ? digest([spec.idempotencyKey, pathKey(root)]) : null);
    const sharedFingerprint = /** @type {string} */ (sharedFile
      ? digest([spec.role, spec.access, spec.task, spec.acceptance, pathKey(root), ...(spec.harness ? [spec.harness] : [])])
      : null);
    /** @type {() => DelegationError} */
    const conflict = () => fail('E_CONFLICT', 'The same key already corresponds to another task or workspace.');
    /** @type {() => DelegationError} */
    const launchUnknown = () => fail('E_LAUNCH_UNKNOWN', 'The launch could not be confirmed. It will not be resent with this key.');

    /** @type {() => { entry: DelegationEntry, created: boolean }} */
    const reserveOwn = () => /** @type {{ entry: DelegationEntry, created: boolean }} */ (ledger((entries) => {
      if (entries[key]) return { value: { entry: entries[key], created: false } };
      const selected = selectAgent(root, roles[spec.role], spec.access, spec.harness, spec.attempt ?? 0);
      /** @type {DelegationEntry} */
      const entry = { fingerprint, workspace: spec.workspace, root, agent: selected.agent, model: selected.model,
        access: spec.access,
        status: 'launch-unknown', criterionDigest: criterionDigest(spec.acceptance),
        // A strict hub denies agent_session_create, with or without a run.
        ...(durableLaunch ? { launchOperation: randomUUID() } : {}),
        ...(followupId ? { followupId } : {}) };
      entries[key] = entry;
      return { value: { entry, created: true }, write: true };
    }));
    /** @type {() => unknown} */
    const clearOwnReservation = () => ledger((entries) => {
      if (entries[key] && !entries[key].sessionId) { delete entries[key]; return { write: true }; }
      return {};
    });
    /** @type {() => void} */
    const clearSharedReservation = () => {
      if (!sharedLedger) return;
      sharedLedger((entries) => {
        if (entries[sharedKey] && !entries[sharedKey].sessionId) { delete entries[sharedKey]; return { write: true }; }
        return {};
      });
    };
    /** @type {() => void} */
    const clearReservations = () => { clearOwnReservation(); clearSharedReservation(); };

    /** @type {(entry: DelegationEntry) => Promise<LaunchResult>} */
    const adoptEntry = async (entry) => {
      const info = await lookup(/** @type {string} */ (entry.sessionId));
      if (entry.launchOperation && info.status === 'unavailable') {
        return { sessionId: /** @type {string} */ (entry.sessionId), status: 'interrupted', agent: /** @type {string} */ (entry.agent), reused: true };
      }
      if (entry.launchUnverified) {
        // Candidate adoption requires a positive agent match: silence from
        // the hub does not confirm the launch was the one requested.
        if (info.agentId !== entry.agent) throw launchUnknown();
        clearLaunchUnverifiedFor(entry);
      } else if (info.agentId !== undefined && info.agentId !== null && info.agentId !== entry.agent) throw launchUnknown();
      return { sessionId: /** @type {string} */ (entry.sessionId), status: /** @type {string} */ (info.status), agent: /** @type {string} */ (entry.agent),
        ...(entry.model ? { model: entry.model } : {}), reused: true };
    };
    /** @type {(sharedEntry: DelegationEntry) => DelegationEntry} */
    const mirrorSharedEntry = (sharedEntry) => {
      /** @type {DelegationEntry} */
      const entry = { ...metadataOf(sharedEntry), fingerprint, workspace: spec.workspace,
        root: sharedEntry.root ?? root, agent: sharedEntry.agent, model: sharedEntry.model,
        status: sharedEntry.status ?? 'launch-unknown', sessionId: sharedEntry.sessionId };
      ledger((entries) => { entries[key] = entry; return { write: true }; });
      return entry;
    };
    /** @type {(ownEntry: DelegationEntry) => void} */
    const ensureSharedMirrorsOwn = (ownEntry) => {
      const sharedLedgerFn = /** @type {(change: (entries: Record<string, DelegationEntry>) => { value?: unknown, write?: boolean }) => unknown} */ (sharedLedger);
      const verdict = /** @type {string} */ (sharedLedgerFn((entries) => {
        const existing = entries[sharedKey];
        if (existing) {
          if (existing.fingerprint !== sharedFingerprint) return { value: 'conflict' };
          if (existing.sessionId && existing.sessionId !== ownEntry.sessionId) return { value: 'conflict' };
          if (existing.sessionId) return { value: 'ok' };
          // Placeholder without sessionId (crash between registries):
          // backfill session/status/metadata from the owning ledger.
          entries[sharedKey] = { ...existing, ...metadataOf(ownEntry), fingerprint: sharedFingerprint,
            root: ownEntry.root ?? root, agent: ownEntry.agent, model: ownEntry.model,
            status: ownEntry.status ?? 'launch-unknown', sessionId: ownEntry.sessionId };
          return { value: 'ok', write: true };
        }
        entries[sharedKey] = { ...metadataOf(ownEntry), fingerprint: sharedFingerprint, root: ownEntry.root ?? root,
          agent: ownEntry.agent, model: ownEntry.model, status: ownEntry.status ?? 'launch-unknown',
          sessionId: ownEntry.sessionId };
        return { value: 'ok', write: true };
      }));
      if (verdict === 'conflict') throw conflict();
    };
    /** @type {(targetFile: string, entryKey: string, expectedFingerprint: string) => Promise<{ kind: 'gone' } | { kind: 'session', entry: DelegationEntry } | { kind: 'timeout' }>} */
    const waitForLaunch = async (targetFile, entryKey, expectedFingerprint) => {
      const waitStartedAt = Date.now();
      while (true) {
        const entry = readLedger(targetFile).entries[entryKey];
        if (!entry) return { kind: 'gone' };
        if (entry.fingerprint !== expectedFingerprint) throw conflict();
        if (entry.sessionId) return { kind: 'session', entry };
        if (Date.now() - waitStartedAt >= launchWaitMs) return { kind: 'timeout' };
        await sleepMs(launchPollMs);
      }
    };

    /**
     * Prepares and records the worktree of one reservation, one process at a
     * time: a retry can find the first attempt alive and still preparing.
     * Null means the reservation was cleared or replaced meanwhile.
     */
    /** @type {(ownEntry: DelegationEntry, prepare: (key: string) => Record<string, unknown>, timeoutMs?: number) => Record<string, unknown> | null} */
    const prepareWorktree = (ownEntry, prepare, timeoutMs = 20_000) => {
      let held = false;
      try {
        return withFileLock(file + '.' + key.slice(0, 24) + '.worktree.lock', () => {
          held = true;
          const current = readLedger(file).entries[key];
          if (!current || current.launchOperation !== ownEntry.launchOperation) return null;
          const metadata = current.worktreePath ? current : prepare(key);
          if (validateTask && !validateTask(/** @type {DelegationEntry} */ (metadata))) throw new Error('Invalid worktree');
          if (metadata !== current) {
            ledger((entries) => { entries[key] = /** @type {DelegationEntry} */ ({ ...ownEntry, ...metadata }); return { write: true }; });
          }
          return metadata;
        }, { timeoutMs });
      } catch (err) {
        // Whoever holds the lock also owns this launch: leave its reservation alone.
        if (!held) throw launchUnknown();
        throw err;
      }
    };
    /** @type {(err: unknown) => DelegationError} */
    const worktreeFailure = (err) => {
      const errObj = /** @type {{ message?: unknown } | null | undefined} */ (err);
      const cause = safeText(String(errObj?.message ?? err), 200);
      return fail('E_WORKTREE', `Could not prepare the worktree. No task was sent to the agent.${cause ? ` Cause: ${cause}` : ''}`);
    };

    /** @type {(entry: DelegationEntry, metadata: Record<string, unknown>) => Promise<HubInfo>} */
    const dispatch = async (entry, metadata) => {
      // Budget guard first: an exhausted run-scoped delegation never reaches
      // the safety evaluation or the hub (in-budget runs pass untouched, so
      // normal delegations are not double-gated by the spend policy).
      if (typeof assertBudgetSpendable === 'function' && followupId) {
        await assertBudgetSpendable(followupId);
      }
      if (typeof assertSafetyAllowed === 'function') {
        await assertSafetyAllowed({
          kind: 'delegate', agent: entry.agent, access: spec.access, workspace: spec.workspace,
          root: entry.root ?? root, targetKey: spec.idempotencyKey,
          ...(followupId ? { followupId } : {}),
          ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
        });
      }
      /** @type {LaunchPayload} */
      const payload = { agent: entry.agent, model: entry.model, mode: spec.access,
        workspace: /** @type {string} */ (metadata.worktreePath ?? root), prompt: stamp(taskEnvelope(spec, envelopeOptionsFor(root))) };
      return entry.launchOperation
        ? /** @type {(operation: string, payload: LaunchPayload) => Promise<HubInfo>} */ (durableLaunch)(entry.launchOperation, payload)
        : callHub('agent_session_create', payload);
    };
    /** @type {(args: { ownEntry: DelegationEntry, sharedEntry: DelegationEntry | null }) => Promise<LaunchResult>} */
    const launch = async ({ ownEntry, sharedEntry }) => {
      /** @type {(fields: DelegationEntry, metadata: Record<string, unknown>) => void} */
      const persistBoth = (fields, metadata) => {
        ledger((entries) => { entries[key] = /** @type {DelegationEntry} */ ({ ...ownEntry, ...metadata, ...fields }); return { write: true }; });
        if (sharedLedger) {
          sharedLedger((entries) => { entries[sharedKey] = /** @type {DelegationEntry} */ ({ ...sharedEntry, ...metadata, ...fields }); return { write: true }; });
        }
      };
      /** @type {Record<string, unknown>} */
      let metadata = {};
      if (prepareTask) {
        try {
          const prepared = prepareWorktree(ownEntry, prepareTask);
          if (!prepared) throw launchUnknown();
          metadata = prepared;
          if (sharedLedger) {
            sharedLedger((entries) => { entries[sharedKey] = /** @type {DelegationEntry} */ ({ ...sharedEntry, ...metadata }); return { write: true }; });
          }
        } catch (err) {
          if (/** @type {{ code?: unknown } | null | undefined} */ (err)?.code === 'E_LAUNCH_UNKNOWN') throw err;
          clearReservations();
          throw worktreeFailure(err);
        }
      }
      /** @type {HubInfo} */
      let info;
      try {
        info = await dispatch(ownEntry, metadata);
      } catch (err) {
        const errObj = /** @type {{ safetyReasons?: unknown, code?: unknown } | null | undefined} */ (err);
        if (Array.isArray(errObj?.safetyReasons) || ['E_POLICY', 'E_BUDGET_EXHAUSTED', 'E_HALTED'].includes(String(errObj?.code))) {
          // Denied, approval-blocked, over budget or paused before dispatch: clear the
          // reservation (the key stays retryable after a raise, approval or resume) and
          // surface the typed error untouched (never launch-unknown).
          clearReservations();
          throw err;
        }
        if (errObj?.code === 'E_NOT_SENT') {
          clearReservations();
          throw fail('E_NOT_SENT', 'The local hub did not confirm delivery; no task was sent. It can be retried with the same key.');
        }
        // The hub may already have accepted the call. Never auto-retry an ambiguous launch.
        throw launchUnknown();
      }
      if (!idPattern.test(info?.sessionId ?? '')) throw launchUnknown();
      if (info.agentId !== ownEntry.agent) {
        // The hub created something under a different agent than requested:
        // keep the candidate so status/retry can reconcile by lookup, and
        // never create a second session under this key.
        persistBoth({ sessionId: info.sessionId, status: 'launch-unknown', launchUnverified: true }, metadata);
        throw launchUnknown();
      }
      persistBoth({ sessionId: info.sessionId, status: info.status }, metadata);
      return { sessionId: /** @type {string} */ (info.sessionId), status: info.status || 'queued', agent: /** @type {string} */ (ownEntry.agent),
        ...(ownEntry.model ? { model: ownEntry.model } : {}), reused: info.reused === true };
    };

    for (let cycle = 0; cycle < 3; cycle += 1) {
      const ownReserved = reserveOwn();
      const ownEntry = ownReserved.entry;
      if (ownEntry.fingerprint !== fingerprint) throw conflict();
      if (ownEntry.sessionId) {
        if (sharedLedger) ensureSharedMirrorsOwn(ownEntry);
        return adoptEntry(ownEntry);
      }
      if (sharedLedger) {
        const sharedReserved = /** @type {{ entry: DelegationEntry, created: boolean }} */ (sharedLedger((entries) => {
          if (entries[sharedKey]) return { value: { entry: entries[sharedKey], created: false } };
          /** @type {DelegationEntry} */
          const entry = { fingerprint: sharedFingerprint, root, agent: ownEntry.agent, model: ownEntry.model,
            access: spec.access,
            status: 'launch-unknown', criterionDigest: ownEntry.criterionDigest };
          entries[sharedKey] = entry;
          return { value: { entry, created: true }, write: true };
        }));
        if (sharedReserved.entry.fingerprint !== sharedFingerprint) {
          if (ownReserved.created) clearOwnReservation();
          throw conflict();
        }
        if (sharedReserved.entry.sessionId) return adoptEntry(mirrorSharedEntry(sharedReserved.entry));
        if (!sharedReserved.created) {
          const waited = await waitForLaunch(/** @type {string} */ (sharedFile), sharedKey, sharedFingerprint);
          if (waited.kind === 'session') return adoptEntry(mirrorSharedEntry(waited.entry));
          if (waited.kind === 'gone') continue;
          throw fail('E_LAUNCH_UNKNOWN', 'The previous launch was not confirmed and was not retried.');
        }
        return launch({ ownEntry, sharedEntry: sharedReserved.entry });
      }
      if (!ownReserved.created) {
        // Only the new Rack tool can prove absence of a prior launch. A
        // prepared worktree is required; legacy reservations remain untouched.
        const durable = Boolean(ownEntry.launchOperation && durableLaunch);
        /** @type {Record<string, unknown>} */
        let prepared = ownEntry;
        if (!durable || !ownEntry.worktreePath || !validateTask?.(ownEntry)) {
          const waited = await waitForLaunch(file, key, fingerprint);
          if (waited.kind === 'session') return adoptEntry(waited.entry);
          if (waited.kind === 'gone') continue;
          if (!durable || ownEntry.worktreePath || !prepareTask) {
            throw fail('E_LAUNCH_UNKNOWN', 'The previous launch was not confirmed and was not retried.');
          }
          // The worktree is recorded before any dispatch, so its owner died (or
          // is still busy) preparing it and the operation can continue here.
          /** @type {Record<string, unknown> | null} */
          let recovered;
          try { recovered = prepareWorktree(ownEntry, prepareTask, 2_000); } catch (err) {
            if (/** @type {{ code?: unknown } | null | undefined} */ (err)?.code === 'E_LAUNCH_UNKNOWN') throw err;
            throw worktreeFailure(err);
          }
          if (!recovered) continue;
          prepared = recovered;
        }
        const info = await dispatch(ownEntry, prepared);
        if (!idPattern.test(info?.sessionId ?? '') || info.agentId !== ownEntry.agent) throw launchUnknown();
        ledger((entries) => {
          const current = entries[key];
          if (current?.launchOperation !== ownEntry.launchOperation || (current?.sessionId && current.sessionId !== info.sessionId)) throw conflict();
          entries[key] = { .../** @type {DelegationEntry} */ (current), sessionId: info.sessionId, status: info.status };
          return { write: true };
        });
        return { sessionId: /** @type {string} */ (info.sessionId), agent: /** @type {string} */ (info.agentId), status: /** @type {string} */ (info.status),
          ...(ownEntry.model ? { model: ownEntry.model } : {}), reused: info.reused === true };
      }
      return launch({ ownEntry, sharedEntry: null });
    }
    throw launchUnknown();
  }

  return {
    confirmedSession(key, followupId) {
      if (typeof key !== 'string' || !keyPattern.test(key)) return null;
      const entry = /** @type {DelegationEntry | undefined} */ (ledger((entries) => ({ value: entries[delegationKey(key)] })));
      return entry?.sessionId && !entry.launchUnverified && entry.followupId === followupId ? entry.sessionId : null;
    },
    async listTasks() {
      const rows = /** @type {DelegationEntry[]} */ (ledger((entries) => ({ value: Object.values(entries).reverse() })));
      const tasks = await Promise.all(rows.slice(0, 30).map(async (row) => {
        let status = row.sessionId ? 'unknown' : 'launch-unknown';
        if (row.sessionId) {
          try { status = /** @type {string} */ ((await lookup(row.sessionId)).status); } catch { /* the hub did not give status */ }
          if (row.launchOperation && status === 'unavailable') status = 'interrupted';
        }
        return { taskId: row.taskId ?? null, sessionId: row.sessionId ?? null, agent: row.agent, status };
      }));
      return { tasks, total: rows.length };
    },
    async delegate(raw, beforeLaunch, signal) {
      const spec = request(raw);
      if (spec.harness) selectAgent(resolveWorkspace(spec.workspace), roles[spec.role], spec.access, spec.harness, spec.attempt ?? 0);
      // A cold hub is preparation, not a launch. Do not claim the key before it is ready.
      if (signal?.aborted) throw fail('E_NOT_SENT', 'Delegation was cancelled before launch.');
      if (ensureLaunchReady) {
        try { await ensureLaunchReady(); } catch (err) {
          const errObj = /** @type {{ code?: unknown } | null | undefined} */ (err);
          if (errObj?.code === 'E_POLICY') throw err;
          throw fail('E_NOT_SENT', 'The local hub was not ready; no delegation was sent.');
        }
        if (signal?.aborted) throw fail('E_NOT_SENT', 'Delegation was cancelled before launch.');
      }
      const followupId = beforeLaunch?.()?.followupId;
      const key = delegationKey(spec.idempotencyKey);
      const signature = digest(spec);
      const current = inflight.get(key);
      if (current) {
        if (current.signature !== signature) throw fail('E_CONFLICT', 'The same key already corresponds to another task.');
        return { ...await current.promise, reused: true };
      }
      const promise = start(spec, key, followupId);
      inflight.set(key, { signature, promise });
      try { return await promise; } finally { inflight.delete(key); }
    },
    // A wake confirms execution only. The public status still computes evidence.
    async observeRuntime(args) {
      const entry = sessionId(args, ['sessionId']);
      const id = /** @type {string} */ (entry.sessionId);
      const info = await lookup(id);
      if (entry.launchOperation && info.status === 'unavailable') return { sessionId: id, status: 'interrupted' };
      const status = /** @type {string} */ (info.status);
      const { turnCount, exitCode } = info;
      // Tokens-as-reported only: forwarded when the hub info actually carries
      // a complete usage report; absent usage stays absent (null upstream),
      // never estimated or zero-filled here.
      const tokensReported = terminal.has(status) ? tokensReportedOf(info) : null;
      return { sessionId: id, status, turn: turnCount || undefined,
        ...(terminal.has(status) ? { evidence: { observed: { exitCode,
          ...(tokensReported !== null ? { tokensReported } : {}) } } } : {}) };
    },
    async status(args) {
      const entry = sessionId(args, ['sessionId']);
      const id = /** @type {string} */ (entry.sessionId);
      const info = await lookup(id);
      const settled = settledVerification({ entry, readVerification, artifactIdentity }, info.turnCount);
      const kept = settled ? { settledVerification: settled } : {};
      if (entry.launchOperation && info.status === 'unavailable') {
        const known = await remembered(id);
        return { sessionId: id, status: 'interrupted', nextAction: 'review-worktree',
          ...(known ? { turn: known.turnCount, supportsFollowUp: true } : {}), ...kept };
      }
      const status = /** @type {string} */ (info.status);
      const failedByExitCode = info.status === 'failed'
        && Number.isSafeInteger(info.exitCode) && info.exitCode !== 0;
      const receipt = { sessionId: id, status, ...(info.turnCount ? { turn: info.turnCount } : {}),
        ...(typeof info.supportsFollowUp === 'boolean' ? { supportsFollowUp: info.supportsFollowUp } : {}),
        ...(typeof info.followUpMode === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(info.followUpMode)
          ? { followUpMode: info.followUpMode } : {}), ...kept };
      if (!terminal.has(status)) return receipt;
      const result = failedByExitCode
        ? { summary: safeText(info.summary, 1200), files: [], tests: [], blockers: [], structured: false }
        : parseResult(info.summary);
      const changes = taskChanges?.(entry);
      // Additive complete surface: result.summary above stays bounded for
      // compatibility, finalText carries the full stored final text after
      // secret redaction. Completeness is claimed only when redaction left
      // the text byte-identical; otherwise finalTextRedacted flags it.
      const storedSummary = typeof info.summary === 'string' ? info.summary : undefined;
      const finalText = storedSummary !== undefined ? redactSecrets(storedSummary) : undefined;
      const finalTextRedacted = finalText !== undefined && finalText !== storedSummary;
      return { ...receipt, result, ...(finalText !== undefined ? { finalText, finalTextComplete: !finalTextRedacted, ...(finalTextRedacted ? { finalTextRedacted: true } : {}) } : {}),
        ...(changes ? { changes } : {}),
        evidence: delegationEvidence({ info, entry, result, changes, readVerification, artifactIdentity }) };
    },
    async send(args, expectedTurn, beforeSend) {
      const entry = sessionId(args, ['sessionId', 'text']);
      const id = /** @type {string} */ (entry.sessionId);
      // Tracked-variant budget guard: threaded only for sessions whose first
      // delegation carries a followupId; plain sends never reach a variant
      // row and stay untouched. Throws E_BUDGET_EXHAUSTED before dispatch.
      if (typeof assertVariantSendable === 'function') assertVariantSendable(entry.followupId);
      // Same budget guard for run-scoped continuations: an exhausted run
      // receives no further turns (the supervisor pause is the durable form).
      if (typeof assertBudgetSpendable === 'function' && entry.followupId) {
        await assertBudgetSpendable(entry.followupId);
      }
      validateResume?.(entry);
      if (validateTask && !validateTask(entry)) throw fail('E_WORKTREE', 'Can\'t continue: worktree is no longer available.');
      const text = promptText(args.text, 12000);
      let info = await lookup(id);
      if (info.status === 'unavailable') info = await remembered(id) ?? info;
      if (entry.launchUnverified) {
        if (info.agentId !== entry.agent) {
          throw fail('E_LAUNCH_UNKNOWN', 'The launch could not be confirmed. It will not be resent with this key.');
        }
        clearLaunchUnverifiedFor(entry);
      }
      if (Number.isSafeInteger(expectedTurn) && info.turnCount !== expectedTurn) {
        throw fail('E_STALE_TURN', 'The worker is no longer at the question turn.');
      }
      if (info.status === 'cancelled') throw fail('E_CANCELLED', 'The session was cancelled; it cannot be continued.');
      if (info.status === 'unavailable') {
        if (entry.launchOperation) throw fail('E_LAUNCH_INTERRUPTED', 'The launch receipt survived, but the worker is no longer available. Review its worktree before starting new work.');
        throw fail('E_EXPIRED', 'The session is no longer in the hub.');
      }
      if (!terminal.has(/** @type {string} */ (info.status)) || !info.supportsFollowUp) throw fail('E_NOT_READY', 'The session is not ready for another turn.');
      // The bridge passes the MCP abort signal as this handler's third
      // argument; only a function is a reservation callback.
      if (typeof beforeSend === 'function') {
        // Run-scoped send: predict the exact turn this dispatch will create
        // from this same hub lookup (current turnCount + 1), so prediction
        // and dispatch share one status read. A hub that cannot confirm the
        // current turn fails closed here: nothing is reserved or dispatched.
        // expectedTurn, when supplied, was already matched against the same
        // turnCount above, so nextTurn is also expectedTurn + 1 on that path.
        const turnCount = /** @type {number} */ (info.turnCount);
        if (!Number.isSafeInteger(turnCount) || turnCount < 1) {
          throw fail('E_STALE_TURN', 'The worker turn could not be confirmed for a reserved follow-up. No message was sent.');
        }
        const reserved = await beforeSend(turnCount + 1, id);
        if (!reserved || typeof reserved.followupId !== 'string' || !reserved.followupId) {
          throw fail('E_POLICY', 'The follow-up reservation could not be established. No message was sent.');
        }
      }
      // Safety guard at the last responsible moment (after the send-turn
      // reservation, immediately before dispatch) — same pattern as the
      // variant budget guard above, evaluated against the session's
      // recorded access (entries written before this field existed read
      // as read-only continuations).
      if (typeof assertSafetyAllowed === 'function') {
        await assertSafetyAllowed({
          kind: 'send', agent: entry.agent, access: entry.access ?? 'read-only',
          workspace: /** @type {string} */ (entry.workspace), root: /** @type {string} */ (entry.root), targetKey: id, sessionId: id,
          ...(entry.followupId ? { followupId: entry.followupId } : {}),
        });
      }
      await callHub('agent_session_send', { sessionId: id, message: stamp(followUpEnvelope(text, envelopeOptionsFor(resolveWorkspace(/** @type {string} */ (entry.workspace))))) });
      return { sessionId: id, accepted: true };
    },
  };
}

import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import {
  normalizeSchedulerConfig, normalizeWakeConfig, schedulerFieldError, assertRelativeSchedulerPath,
} from './mission-scheduler-config.mjs';
import { withFileLock, writeDurableJson } from './lock.mjs';
import { openCodeSessionId, openCodeMessageId } from './opencode-observer.mjs';
import { redactSecrets } from './redact.mjs';
import { resolveTelemetryEmitter } from './telemetry.mjs';
import { canonicalProjection, stateHashForEvents } from './run-snapshots.mjs';
import { MEMORY_TYPES, addMemory, readMemory, setMemoryStatus } from './memory.mjs';
import { DEFAULT_RESULT_FORMAT } from './task-envelope.mjs';
import {
  normalizeBudget, hasBudget, deriveSpend, evaluateBudget, semanticCacheKey,
  tokensReportedOf,
} from './budget.mjs';
import { evaluateSafetyPolicy, auditSafetyDecision } from './safety-policy.mjs';
import {
  SELF_EDIT_VALUE_MAX_BYTES, SELF_EDIT_DEFAULT_EPSILON, SELF_EDIT_DEFAULT_MIN_SCORE,
  parseSelfEditTarget, selfEditDefForTarget, validateSelfEditValue, validateSelfEditRationale,
  cloneSelfEditValue, readRoutingLeaf, writeRoutingLeaf, readAutomaticMemory, writeAutomaticMemory,
} from './self-edit.mjs';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const token = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const session = /^[a-zA-Z0-9_-]{8,128}$/;
const sha256Hex = /^[0-9a-f]{64}$/;
const terminal = new Set(['completed', 'failed', 'cancelled']);
const unavailable = () => fail('E_NOT_FOUND', 'Run not available.');
const fail = (code, message) => Object.assign(new Error(message), { code });
const input = () => fail('E_INPUT', 'Invalid run arguments.');
const integer = (n) => Number.isSafeInteger(n);
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const variantKeyPattern = /^[A-Za-z0-9_.:-]{1,128}$/;
// Cross-node sync (DISTRIBUTED-RACK §7.13 smallest slice): a node id is a
// bounded colon-free token so holder ids can embed it as
// 'node:<nodeId>:<participant>' without ambiguity. The holder pattern is the
// stored form; plain participant tokens stay valid for legacy rows.
const syncNodeIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const syncNodeHolderPattern = /^node:[A-Za-z0-9][A-Za-z0-9_-]{0,63}:[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const sleepMs = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// Variant spawning (§7.6 smallest slice): N sibling follow-up rows for one
// checkpoint, keyed deterministically as baseKey + ':v' + index so a
// restarted supervisor re-derives identical followup ids and the delegation
// ledger returns the same sessions (no duplicate launches). The default
// baseKey mirrors the mission supervisor's checkpoint key.
export const variantBaseKey = (runId, checkpointIndex) => `mission:${runId}:cp:${checkpointIndex}`;
export const variantIdempotencyKey = (baseKey, index) => `${baseKey}:v${index}`;

// Multiplayer (§7.1 smallest honest slice): several users/agents share ONE
// rack and its runs through this single-host store — presence heartbeats, a
// per-run role-grant table and a CAS holder claim are additive tables/fields
// in runs.json, written by the same lock+tx as everything else. This is NOT
// a CRDT/replication engine: there is exactly one writer at a time (the file
// lock) and one host's journal; multi-host sync stays residual (§7.13). The
// run journal (inbox/events) is already the shared mission state — presence
// and grants are coordination metadata over it, not a second sync store.
// Transitional authorization rule (see roleOf): a run with NO grants keeps
// today's behavior exactly (any project-authorized participant acts as
// before); once ANY grant exists for a run, non-granted participants are
// viewers. The first grant act (legacy mode, project-authorized grantor)
// seeds the grantor as owner, so enforced mode always starts with an owner.
export const PRESENCE_TTL_MS = 60000;
export const RUN_ROLES = Object.freeze(['viewer', 'editor', 'coordinator', 'owner']);
// Sandbox-safety approvals (§7.10 smallest honest slice): one-time-use human
// approvals for policy actions that returned approve-required. Rows live in
// this store's additive `approvals` table under the same lock+tx; there is
// no standing-approval issuance in this slice. Semantics: an approval is
// per-action-use — consumeApproval marks consumedAt inside its tx and the
// same request can never authorize a second dispatch (state stays
// 'approved' with consumedAt set, so the audit history stays readable).
// Identity: requestKey = hash([projectSessionId, actionKind, targetKeyHash,
// requester]) — targetKey is hashed at rest (ids/codes only, never raw
// target text) and a runId-scoped approval only consumes for that run
// (resolved from an explicit runId or a followupId at consume time).
export const DEFAULT_APPROVAL_TTL_MS = 15 * 60 * 1000;
export const APPROVAL_KINDS = Object.freeze([
  'delegate', 'send', 'publish', 'merge', 'spend', 'shell', 'file-write',
]);
const runRoleRank = { viewer: 0, editor: 1, coordinator: 2, owner: 3 };

function variantBudgetOf(budget) {
  if (budget === undefined) return {};
  if (!budget || typeof budget !== 'object' || Array.isArray(budget)
      || Object.keys(budget).some((key) => !['maxTurns', 'maxWallMs'].includes(key))) throw input();
  const normalized = {};
  for (const key of ['maxTurns', 'maxWallMs']) {
    if (budget[key] !== undefined) {
      if (!integer(budget[key]) || budget[key] < 1) throw input();
      normalized[key] = budget[key];
    }
  }
  return normalized;
}
const sameVariantBudget = (a, b) => JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});

// Run-scoped shared memory (SHARED-MEMORY slice): facts are NOT a second
// store. The fact text lives in the existing per-workspace memory store
// (.silka/decisions.jsonl, via memory.mjs); this module keeps only an index
// table (`memory`: factId -> {runId, projectSessionId, eventId, kind,
// createdAt, supersededBy?}) inside runs.json. Provenance rides in the
// memory row's existing `source` ref:
//   run-memory:v1:run=<runId>:project=<projectSessionId>:event=<eventId|->
//     :actor=<actor>:scope=<scope>:at=<iso>        (values URI-encoded)
// memory.mjs has no scope field (its `tags` are path scopes), so per-agent /
// per-user scope is recorded here: index row + source ref, defaulting to
// the acting agent identity (the event actor, else the configured actor).
// Search is lexical over fact text in the local store: distinct query-token
// overlap (score = matched/query tokens), then recency, then factId.
export const RUN_MEMORY_SUMMARY_MAX_BYTES = 1024;
const memoryFactId = /^[A-Za-z0-9_-]{1,64}$/;
const memoryScopePattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

function oneLine(value, max = 120) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}
function truncateBytes(text, max) {
  if (Buffer.byteLength(text, 'utf8') <= max) return text;
  let out = '';
  let bytes = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (bytes + size > max - 3) break;
    out += ch;
    bytes += size;
  }
  return `${out}…`;
}
function lexicalTokens(text) {
  const found = String(text ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(found.filter((token) => token.length >= 2))];
}
function memorySource({ runId, projectSessionId, eventId, actor, scope, at }) {
  const enc = (value) => encodeURIComponent(String(value ?? '-'));
  return `run-memory:v1:run=${enc(runId)}:project=${enc(projectSessionId)}`
    + `:event=${enc(eventId ?? '-')}:actor=${enc(actor)}:scope=${enc(scope)}:at=${enc(at)}`;
}
function parseMemorySource(source) {
  if (typeof source !== 'string' || !source.startsWith('run-memory:v1:')) return null;
  const out = {};
  for (const part of source.slice('run-memory:v1:'.length).split(':')) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    try { out[part.slice(0, eq)] = decodeURIComponent(part.slice(eq + 1)); } catch { return null; }
  }
  const value = (key) => (out[key] && out[key] !== '-' ? out[key] : null);
  return { runId: value('run'), projectSessionId: value('project'), eventId: value('event'),
    actor: value('actor'), scope: value('scope'), at: value('at') };
}
function cleanActorScope(value) {
  const clean = String(value ?? '').trim();
  if (!clean || clean.length > 64 || /[\u0000-\u001f\u007f]/.test(clean)) throw input();
  return clean;
}
function isSuperseded(row, entry) {
  return Boolean(row?.supersededBy || entry?.replacedBy || entry?.status === 'reemplazada');
}
function supersededByOf(row, entry) {
  return row?.supersededBy || entry?.replacedBy || null;
}
// Deterministic run summary template (no model call): mission identity,
// settled checkpoints (= accepted decisions, the only settlement the run
// store records), receipts, accepted criteria, unanswered participant
// events as pending, and the last event. Capped at 1024 bytes by bytes.
function deriveRunSummary(runId, projectSessionId, records) {
  const receipts = records.filter((r) => r.view.source === 'runtime');
  const decisions = records.filter((r) => r.view.decision);
  const answered = new Set(records.map((r) => r.view.replyTo).filter(Boolean));
  const pending = records.filter((r) => r.view.source === 'participant'
    && (r.view.to === 'dot' || r.view.to === 'worker') && !answered.has(r.view.eventId));
  const receiptText = receipts.map((r) => `${r.receipt?.status ?? 'unknown'}/${r.receipt?.exitCode ?? '?'}`).join(',');
  const lines = [
    `Mission run ${runId} (project ${projectSessionId}): ${records.length} events.`,
    `Checkpoints settled: ${decisions.length} accepted decision(s).`,
    `Receipts: ${receipts.length}${receipts.length ? ` [${receiptText}]` : ''}.`,
    `Accepted decisions: ${decisions.length}.`,
    ...decisions.slice(0, 6).map((r) => `- ${oneLine(r.view.decision.criterion, 140)}`),
    ...(decisions.length > 6 ? [`- (+${decisions.length - 6} more)`] : []),
    `Pending: ${pending.length} unanswered participant event(s)`
      + `${pending.length ? ` [${pending.slice(0, 4).map((r) => String(r.view.eventId).slice(0, 8)).join(',')}]` : ''}.`,
  ];
  const last = records[records.length - 1];
  lines.push(last
    ? `Last event: ${last.view.eventId} ${last.view.source} ${oneLine(last.view.text, 120)}`
    : 'Last event: none.');
  return truncateBytes(redactSecrets(lines.join('\n')), RUN_MEMORY_SUMMARY_MAX_BYTES);
}

function fields(args, allow, required = allow) {
  if (!args || typeof args !== 'object' || Array.isArray(args)
      || Object.keys(args).some((key) => !allow.includes(key))
      || required.some((key) => !Object.hasOwn(args, key))) throw input();
}
// Scheduler config/state on the run record (multi-mission scheduler slice):
// additive fields with the same lazy-migration pattern as the followups /
// setups / variants tables — runs opened before this slice simply have no
// schedulerConfig/schedulerState and read back with defaults
// (priority 0, wake {onMessageToDot:true}, empty state). Config is seeded
// at open() time (or later via setSchedulerConfig for legacy runs); state
// is written only by scheduler ticks through updateSchedulerState, inside
// the existing tx, and only when a value actually changes.
const defaultSchedulerState = () => ({
  lastAdvancedAt: null, readySince: null, fileSnapshots: {},
  lastCronFireMinute: null, lastMessageEventId: null,
});
function schedulerConfigOf(run) {
  if (!run.schedulerConfig) return null;
  const { priority, wake } = normalizeSchedulerConfig(run.schedulerConfig);
  return { priority, wake };
}
function schedulerStateOf(run) {
  const state = run.schedulerState && typeof run.schedulerState === 'object' && !Array.isArray(run.schedulerState)
    ? run.schedulerState : {};
  return {
    lastAdvancedAt: typeof state.lastAdvancedAt === 'string' ? state.lastAdvancedAt : null,
    readySince: typeof state.readySince === 'string' ? state.readySince : null,
    fileSnapshots: state.fileSnapshots && typeof state.fileSnapshots === 'object'
      && !Array.isArray(state.fileSnapshots) ? { ...state.fileSnapshots } : {},
    lastCronFireMinute: integer(state.lastCronFireMinute) ? state.lastCronFireMinute : null,
    lastMessageEventId: typeof state.lastMessageEventId === 'string' ? state.lastMessageEventId : null,
  };
}
function assertUuid(id) {
  if (typeof id !== 'string' || !uuid.test(id)) throw input();
}
function recordOf(table, key) {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}
// Process-local change registry, keyed by resolved store directory: any
// instance in this process notifies every subscriber for the same directory.
// This is NOT a cross-process signal (see watch-wake.mjs for the fs.watch
// topology that covers the separate watcher/bridge processes). Listeners run
// synchronously after the file lock is released and after writeDurableJson
// has committed; a throwing listener never breaks the mutation.
const changeListenersByDirectory = new Map();
function changeListenersFor(directory) {
  const key = path.resolve(directory);
  let listeners = changeListenersByDirectory.get(key);
  if (!listeners) {
    listeners = new Set();
    changeListenersByDirectory.set(key, listeners);
  }
  return listeners;
}
function notifyRunsChanged(directory) {
  const listeners = changeListenersByDirectory.get(path.resolve(directory));
  if (!listeners) return;
  for (const listener of [...listeners]) {
    try { listener(); } catch { /* a listener must never break a committed tx */ }
  }
}

function position(after, id, count) {
  if (after === undefined) return 0;
  if (typeof after !== 'string' || after.length > 96) throw input();
  const value = Buffer.from(after, 'base64url').toString('utf8');
  const [bound, sequence] = value.split(':');
  const n = Number(sequence);
  if (bound !== id || !integer(n) || n < 0 || n > count
      || Buffer.from(id + ':' + n).toString('base64url') !== after) throw input();
  return n;
}

export function createPersistentRuns({ directory, authorize, observe, observeOpenCode, completionTarget, findRackSession, resumeWorker, actor, telemetry, onChange, memoryWorkspaceFor, selfEditWorkspaceFor, runSelfEvals, defaultBudget, nodeId, now = () => new Date().toISOString() }) {
  // Optional node identity for cross-node sync (run-sync.mjs): when unset the
  // instance is a legacy local-first store — no writer gate ever fires and
  // runs carry no writer fields, exactly as before this slice.
  if (nodeId !== undefined && (typeof nodeId !== 'string' || !syncNodeIdPattern.test(nodeId))) throw input();
  const localNodeId = nodeId ?? null;
  // Per-project default budget (connector settings.defaultBudget, injected by
  // run-connector): validated once here with the same field-named rules as a
  // per-run budget; a run opened without an explicit budget inherits it.
  const defaultRunBudget = normalizeBudget(defaultBudget, 'defaultBudget');
  if (memoryWorkspaceFor !== undefined && typeof memoryWorkspaceFor !== 'function') throw input();
  if (selfEditWorkspaceFor !== undefined && typeof selfEditWorkspaceFor !== 'function') throw input();
  if (runSelfEvals !== undefined && typeof runSelfEvals !== 'function') throw input();
  // Opt-in injected sink (default shared no-op emitter: one enabled check per
  // instrumented step, no now()/I/O when unset). See telemetry.mjs.
  const emit = resolveTelemetryEmitter(telemetry, { now });
  const file = path.join(directory, 'runs.json');
  if (onChange !== undefined) {
    if (typeof onChange !== 'function') throw input();
    changeListenersFor(directory).add(onChange);
  }
  function tx(fn) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    let committed = false;
    const value = withFileLock(file + '.lock', () => {
      let db;
      try { db = JSON.parse(fs.readFileSync(file, 'utf8')); }
      catch (err) {
        if (err.code !== 'ENOENT') throw fail('E_STATE', 'The run store could not be read.');
        db = { version: 1, runs: {}, events: {}, attempts: {}, operations: {} };
      }
      if (db?.version !== 1 || ['runs', 'events', 'attempts', 'operations'].some((key) =>
        !db[key] || typeof db[key] !== 'object' || Array.isArray(db[key]))) {
        throw fail('E_STATE', 'The run store is invalid.');
      }
      if (!Object.hasOwn(db, 'followups')) db.followups = {};
      if (!db.followups || typeof db.followups !== 'object' || Array.isArray(db.followups)) {
        throw fail('E_STATE', 'Invalid run follow-up state.');
      }
      if (!Object.hasOwn(db, 'setups')) db.setups = {};
      if (!db.setups || typeof db.setups !== 'object' || Array.isArray(db.setups)) {
        throw fail('E_STATE', 'Invalid project setup state.');
      }
      if (!Object.hasOwn(db, 'variants')) db.variants = {};
      if (!db.variants || typeof db.variants !== 'object' || Array.isArray(db.variants)) {
        throw fail('E_STATE', 'Invalid run variant state.');
      }
      if (!Object.hasOwn(db, 'memory')) db.memory = {};
      if (!db.memory || typeof db.memory !== 'object' || Array.isArray(db.memory)) {
        throw fail('E_STATE', 'Invalid run memory index state.');
      }
      if (!Object.hasOwn(db, 'presence')) db.presence = {};
      if (!db.presence || typeof db.presence !== 'object' || Array.isArray(db.presence)) {
        throw fail('E_STATE', 'Invalid run presence state.');
      }
      if (!Object.hasOwn(db, 'grants')) db.grants = {};
      if (!db.grants || typeof db.grants !== 'object' || Array.isArray(db.grants)) {
        throw fail('E_STATE', 'Invalid run grant state.');
      }
      if (!Object.hasOwn(db, 'selfEdits')) db.selfEdits = {};
      if (!db.selfEdits || typeof db.selfEdits !== 'object' || Array.isArray(db.selfEdits)) {
        throw fail('E_STATE', 'Invalid self-edit state.');
      }
      if (!Object.hasOwn(db, 'selfEditConfig')) db.selfEditConfig = {};
      if (!db.selfEditConfig || typeof db.selfEditConfig !== 'object' || Array.isArray(db.selfEditConfig)) {
        throw fail('E_STATE', 'Invalid self-edit config state.');
      }
      if (!Object.hasOwn(db, 'approvals')) db.approvals = {};
      if (!db.approvals || typeof db.approvals !== 'object' || Array.isArray(db.approvals)) {
        throw fail('E_STATE', 'Invalid approval state.');
      }
      if (!Object.hasOwn(db, 'semanticCache')) db.semanticCache = {};
      if (!db.semanticCache || typeof db.semanticCache !== 'object' || Array.isArray(db.semanticCache)) {
        throw fail('E_STATE', 'Invalid semantic cache state.');
      }
      const { value, changed } = fn(db);
      if (changed) {
        writeDurableJson(file, db);
        committed = true;
      }
      return value;
    });
    // AFTER the lock is released and the durable write committed: never on
    // failed writes, never before commit. A listener may safely read the
    // store re-entrantly from here.
    if (committed) notifyRunsChanged(directory);
    return value;
  }
  function runOf(db, id) {
    assertUuid(id);
    const run = recordOf(db.runs, id);
    if (!run) throw unavailable();
    authorize(run.projectId);
    return run;
  }
  // Run-memory helpers. Workspace resolution happens BEFORE the write tx
  // (the resolver may take the project registry lock; lock order is always
  // runs -> memory, never nested the other way). The memory append/mark
  // itself runs INSIDE the runs tx: if it throws (broken ledger), the tx
  // aborts and no index row is committed — writes fail closed, never a
  // reported success. Cross-store atomicity is still impossible: a crash
  // after the memory append but before writeDurableJson commits runs.json
  // leaves an unindexed fact. Search reports both directions as dangling
  // (index-without-fact / fact-without-index) instead of dropping either.
  function resolveMemoryWorkspace(projectSessionId) {
    if (!memoryWorkspaceFor) throw fail('E_POLICY', 'Run memory is not configured for this store.');
    const workspace = memoryWorkspaceFor(projectSessionId);
    if (typeof workspace !== 'string' || !workspace) {
      throw fail('E_POLICY', 'Run memory is not configured for this project.');
    }
    return workspace;
  }
  function projectOfRun(runId) {
    return tx((db) => ({ value: runOf(db, runId).projectId }));
  }
  function authorizeProjectOrNull(projectSessionId) {
    try { authorize(projectSessionId); return true; }
    catch (err) {
      if (['E_NOT_FOUND', 'E_SCOPE'].includes(err?.code)) return false;
      throw err;
    }
  }
  const unavailableSearch = () => ({ state: 'unavailable', items: [], dangling: [] });
  // --- Multiplayer identity/roles/holder helpers (see PRESENCE_TTL_MS note).
  // Provenance honesty: the session ACTOR (this instance's configured actor —
  // the connector id through MCP) is the authorization identity whenever it
  // exists. A claimed participantId arg is a display claim: it is recorded
  // verbatim next to the actor (selfAsserted when they differ, or when no
  // actor is configured at all) and NEVER grants rights by itself. With no
  // configured actor, the claimed id becomes the effective id — self-asserted
  // library/CLI identity, weaker proof, stated as a residual.
  function callerOf(claimed) {
    if (claimed !== undefined && (typeof claimed !== 'string' || !token.test(claimed))) throw input();
    const sessionActor = actor ?? null;
    if (sessionActor !== null) {
      const valid = typeof sessionActor === 'string' && token.test(sessionActor);
      return {
        id: valid ? sessionActor : null, actor: sessionActor,
        claimed: claimed ?? (valid ? sessionActor : null),
        selfAsserted: claimed !== undefined && claimed !== sessionActor,
      };
    }
    return { id: claimed ?? null, actor: null, claimed: claimed ?? null, selfAsserted: claimed !== undefined };
  }
  const effectiveOf = (caller) => caller.id ?? caller.claimed;
  function grantsOf(db, runId) {
    return Object.values(db.grants).filter((row) => row.runId === runId);
  }
  function roleOf(db, run, caller) {
    const grants = grantsOf(db, run.id);
    if (!grants.length) return { mode: 'legacy', role: 'owner', grants };
    const grant = caller.id ? grants.find((row) => row.participantId === caller.id) : undefined;
    return { mode: 'enforced', role: grant?.role ?? 'viewer', grant, grants };
  }
  function assertRole(db, run, caller, minRole) {
    const { mode, role } = roleOf(db, run, caller);
    if (mode === 'legacy') return role;
    if ((runRoleRank[role] ?? 0) < runRoleRank[minRole]) {
      throw fail('E_FORBIDDEN', `Participant ${caller.id ?? 'unknown'} (${role}) cannot perform this action; ${minRole} is required.`);
    }
    return role;
  }
  const heldError = (run) => Object.assign(
    new Error(`Run is held by ${run.holderId} since ${run.holderSince}.`),
    { code: 'E_HELD', holderId: run.holderId, holderSince: run.holderSince ?? null });
  // Holder ids are either a plain participant token (legacy rows and
  // node-less instances, unchanged) or the cross-node form
  // 'node:<nodeId>:<participant>' stored by takeoverRun on node-configured
  // instances. Reads always split the form back apart, so legacy rows and
  // legacy instances keep matching by participant alone.
  function holderParts(holderId) {
    if (typeof holderId !== 'string' || !holderId) return { nodeId: null, participantId: holderId ?? null };
    if (!holderId.startsWith('node:')) return { nodeId: null, participantId: holderId };
    const rest = holderId.slice('node:'.length);
    const split = rest.indexOf(':');
    if (split < 1) return { nodeId: null, participantId: holderId };
    return { nodeId: rest.slice(0, split), participantId: rest.slice(split + 1) };
  }
  const storedHolderId = (effective) => (localNodeId ? `node:${localNodeId}:${effective}` : effective);
  const isHolderCaller = (run, caller) => {
    if (!caller.id || !run.holderId) return false;
    const parts = holderParts(run.holderId);
    if (caller.id !== parts.participantId) return false;
    return parts.nodeId === null || localNodeId === null || parts.nodeId === localNodeId;
  };
  // A holder is live while its claim is fresh: the later of holderSince and
  // its latest presence heartbeat, within PRESENCE_TTL_MS of now.
  function holderLive(db, run, atMs) {
    if (!run.holderId) return false;
    const holderParticipant = holderParts(run.holderId).participantId;
    let last = Date.parse(run.holderSince ?? '');
    for (const row of Object.values(db.presence)) {
      if (row.projectSessionId === run.projectId && row.effectiveParticipantId === holderParticipant) {
        const seen = Date.parse(row.lastSeenAt ?? '');
        if (Number.isFinite(seen)) last = Number.isFinite(last) ? Math.max(last, seen) : seen;
      }
    }
    return Number.isFinite(last) && Number.isFinite(atMs) && (atMs - last) <= PRESENCE_TTL_MS;
  }
  function assertHolder(db, run, caller, atMs) {
    if (!run.holderId) return;
    if (isHolderCaller(run, caller)) return;
    if (!holderLive(db, run, atMs)) return;
    throw heldError(run);
  }
  // --- Cross-node single writer (DISTRIBUTED-RACK): additive writerNodeId /
  // writeEpoch fields on the run record (absent = unclaimed legacy writer,
  // epoch 0). Only the current writer node may advance a run; a stale or
  // foreign node instance fails CLOSED with E_HELD naming the writer node,
  // mirroring the holder claim above. Failover (failoverSync) is the only
  // writer transfer; sync import propagates a higher epoch (see
  // importSyncPacket). Instances without a nodeId never gate (local-first
  // legacy behavior is unchanged).
  function writerOf(run) {
    return {
      writerNodeId: typeof run.writerNodeId === 'string' && run.writerNodeId ? run.writerNodeId : null,
      writeEpoch: integer(run.writeEpoch) && run.writeEpoch >= 0 ? run.writeEpoch : 0,
    };
  }
  function assertWriter(run) {
    if (!localNodeId) return;
    const writer = writerOf(run);
    if (!writer.writerNodeId || writer.writerNodeId === localNodeId) return;
    throw Object.assign(
      new Error(`Run is held by node ${writer.writerNodeId} (write epoch ${writer.writeEpoch}); this node is ${localNodeId}.`),
      { code: 'E_HELD', writerNodeId: writer.writerNodeId, writeEpoch: writer.writeEpoch,
        holderId: run.holderId ?? null, holderSince: run.holderSince ?? null });
  }
  function seedWriter(run) {
    if (localNodeId) { run.writerNodeId = localNodeId; run.writeEpoch = 0; }
  }
  // --- Sandbox-safety approvals (see APPROVAL_KINDS note). Expiry is lazy
  // from the injected now(): pending/approved-unconsumed rows flip to
  // 'expired' inside whichever tx touches them first. Consumed approvals
  // are history and never flip. Blocked consume/decide outcomes return a
  // marker value out of the tx (persisting any expiry flip) and the caller
  // throws the typed error after commit — throwing inside tx would lose
  // the flip because tx only writes on a returned changed:true.
  function approvalView(row) {
    return {
      approvalId: row.id, projectSessionId: row.projectSessionId, runId: row.runId ?? null,
      actionKind: row.actionKind, targetKeyHash: row.targetKeyHash,
      requestedBy: row.requestedBy, requestedAt: row.requestedAt, state: row.state,
      decidedBy: row.decidedBy ?? null, decidedAt: row.decidedAt ?? null,
      ttlMs: row.ttlMs, expiresAt: row.expiresAt, consumedAt: row.consumedAt ?? null,
    };
  }
  function expireApprovalRow(row, atMs) {
    if (row.consumedAt || !['pending', 'approved'].includes(row.state)) return false;
    if (!Number.isFinite(atMs) || atMs <= Date.parse(row.expiresAt ?? '')) return false;
    row.state = 'expired';
    return true;
  }
  function approvalTargetHash(targetKey) {
    if (typeof targetKey !== 'string' || !targetKey.trim() || targetKey.length > 256
        || /[\u0000-\u001f\u007f]/.test(targetKey)) throw input();
    return hash(['approval-target', targetKey]);
  }
  function approvalRequestKey(projectSessionId, actionKind, targetKeyHash, requester) {
    return hash(['approval', projectSessionId, actionKind, targetKeyHash, requester]);
  }
  const approvalBlocked = (reason) => ({ blocked: reason });
  function throwApprovalBlocked(reason) {
    const code = reason === 'denied' ? 'E_APPROVAL_DENIED'
      : reason === 'expired' ? 'E_APPROVAL_EXPIRED' : 'E_APPROVAL_REQUIRED';
    const err = fail(code, reason === 'denied' ? 'The approval was denied; the action cannot proceed.'
      : reason === 'expired' ? 'The approval expired; the action cannot proceed.'
        : 'A one-time approval is required (or was already consumed); the action cannot proceed.');
    err.safetyReasons = [`approval-${reason}`];
    throw err;
  }
  // --- Self-improving slice (§7.5 smallest honest slice): proposals to patch
  // OWN prompts/tools/harness CONFIG only (allowlist in self-edit.mjs), gated
  // by the eval suite, applied versioned against the live value (baseHash)
  // and reversible. No self-edit of evals/gates/grading/self-edit code ever:
  // parseSelfEditTarget throws E_POLICY for those targets at proposal time.
  // Store additions are additive tables like grants/variants:
  //   selfEdits      proposalId -> proposal row (state machine below)
  //   selfEditConfig projectSessionId -> { [prompt target]: {value,
  //                    proposalId, appliedAt} } — the recorded prompt override
  //                    the envelope builders read; file-backed targets
  //                    (routing/recipe) keep their truth in the workspace file
  //                    their existing consumers already read.
  // States: proposed -> evaluating -> accepted|rejected; accepted + applied
  // (appliedAt) -> rolled-back (terminal). Eval transitions happen exactly
  // once: claim token + single final tx, long-running evals outside the tx.
  // Roles: propose editor+, apply/rollback coordinator+ with the holder gate
  // (mirror acceptDecision), evaluate coordinator+ OR system (an unbound
  // in-process instance — actor unset — passing system:true with no
  // participant claim; a bound connector actor can never self-assert it).
  const inflightEvals = new Map();
  const inflightReevals = new Map();
  function resolveSelfEditWorkspace(projectSessionId, def) {
    if (def.surface === 'prompt') return null;
    const resolver = selfEditWorkspaceFor ?? memoryWorkspaceFor;
    if (!resolver) throw fail('E_POLICY', 'Self-edit workspace resolution is not configured.');
    const workspace = resolver(projectSessionId);
    if (typeof workspace !== 'string' || !workspace) {
      throw fail('E_POLICY', 'Self-edit workspace is not configured for this project.');
    }
    return workspace;
  }
  function effectiveAt(db, def, projectSessionId, workspace) {
    if (def.surface === 'prompt') {
      const entry = db.selfEditConfig[projectSessionId]?.[def.target];
      return entry
        ? { value: cloneSelfEditValue(entry.value), absent: false }
        : { value: DEFAULT_RESULT_FORMAT, absent: true };
    }
    if (def.surface === 'routing') return readRoutingLeaf(workspace, def);
    return readAutomaticMemory(workspace);
  }
  function writeSurfaceValue(db, def, projectSessionId, workspace, value, absent, proposalId, at) {
    if (def.surface === 'prompt') {
      const config = db.selfEditConfig[projectSessionId] ?? {};
      if (absent) delete config[def.target];
      else config[def.target] = { value: cloneSelfEditValue(value), proposalId, appliedAt: at };
      if (Object.keys(config).length) db.selfEditConfig[projectSessionId] = config;
      else delete db.selfEditConfig[projectSessionId];
      return;
    }
    if (def.surface === 'routing') {
      writeRoutingLeaf(workspace, def, absent ? null : value);
      return;
    }
    writeAutomaticMemory(workspace, value, absent);
  }
  function previousAppliedProposalId(db, row) {
    const candidates = Object.values(db.selfEdits)
      .filter((other) => other.id !== row.id && other.projectSessionId === row.projectSessionId
        && other.target === row.target && other.appliedAt && !other.rolledBackAt)
      .sort((a, b) => String(b.appliedAt).localeCompare(String(a.appliedAt)));
    return candidates[0]?.id ?? null;
  }
  function candidateFor(db, row) {
    const def = parseSelfEditTarget(row.kind, row.target);
    let config;
    if (def.surface === 'prompt') {
      config = Object.fromEntries(Object.entries(db.selfEditConfig[row.projectSessionId] ?? {})
        .map(([key, entry]) => [key, cloneSelfEditValue(entry.value)]));
      config[def.target] = cloneSelfEditValue(row.patch.value);
    } else if (def.surface === 'routing') {
      config = { role: def.role, size: def.size, field: def.field,
        value: cloneSelfEditValue(row.patch.value), baseValue: cloneSelfEditValue(row.baseValue) };
    } else {
      config = { automaticMemory: cloneSelfEditValue(row.patch.value) };
    }
    return { proposalId: row.id, projectSessionId: row.projectSessionId, runId: row.runId,
      kind: row.kind, target: row.target, value: cloneSelfEditValue(row.patch.value),
      baseValue: cloneSelfEditValue(row.baseValue), config };
  }
  function assertCanEvaluate(db, run, evalArgs) {
    if (evalArgs.system === true && evalArgs.participantId === undefined && actor == null) return 'system';
    const caller = callerOf(evalArgs.participantId);
    assertRole(db, run, caller, 'coordinator');
    return effectiveOf(caller);
  }
  function restorePreviousInTx(db, row, workspace, { by, reason, at }) {
    const def = parseSelfEditTarget(row.kind, row.target);
    writeSurfaceValue(db, def, row.projectSessionId, workspace,
      row.previousValue, row.previousAbsent, row.previousProposalId, at);
    row.state = 'rolled-back';
    row.rolledBackAt = at;
    row.rolledBackBy = by;
    row.rollbackReason = reason;
    row.rollbackOf = row.previousProposalId ?? null;
    const run = recordOf(db.runs, row.runId);
    if (run) {
      row.rollbackEventId = append(db, run, { source: 'participant', to: 'coordinator',
        text: `self-edit:rolled-back:${row.id}:${row.target}` });
    }
  }
  // Eval normalization reuses the evals grading path (composeCaseVerdict +
  // exact from evals/, loaded lazily so importing this store has no harness
  // side effects): any case shape carrying deterministic results is composed
  // through composeCaseVerdict, so a judge pass can never override a failed
  // exact check (deterministic-checks-first, §7.3). Suites-shaped results
  // (runEvaluation) carry per-case `diferencias` for exact failures.
  let harnessPromise = null;
  function loadEvalsHarness() {
    harnessPromise ??= Promise.all([
      import('../../evals/lib/runner.mjs'),
      import('../../evals/graders/exact.mjs'),
      import('../../evals/models.mjs'),
    ]).then(([runner, exactModule, models]) => ({ runner, exact: exactModule.exact, models }));
    return harnessPromise;
  }
  async function normalizeEvalOutcome(raw, { suite, minScore }) {
    const { runner, exact } = await loadEvalsHarness();
    const finish = (score, casesPass, casesTotal, exactFailures, gatePass) => ({
      suite, score, casesPass, casesTotal, exactFailures,
      gate: gatePass && exactFailures === 0 && score >= minScore ? 'pass' : 'fail',
    });
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw input();
    if (Array.isArray(raw.cases)) {
      let passed = 0;
      let exactFailures = 0;
      for (const testCase of raw.cases) {
        if (!testCase || typeof testCase !== 'object') throw input();
        let exactResult = testCase.exactResult ?? null;
        if (!exactResult && testCase.esperado && Object.hasOwn(testCase, 'output')) {
          exactResult = exact(testCase.output, testCase.esperado);
        }
        let judgePassed = testCase.judgePassed ?? null;
        if (judgePassed === null && typeof testCase.judgeScore === 'number') {
          judgePassed = testCase.judgeScore >= (testCase.judgeMin ?? 1);
        }
        if (judgePassed === null && testCase.judge && typeof testCase.judge === 'object') {
          judgePassed = testCase.judge.passed === true;
        }
        const ok = (exactResult || judgePassed !== null)
          ? runner.composeCaseVerdict({ exactResult, judgePassed })
          : testCase.ok === true;
        if (exactResult?.ok === false) exactFailures += 1;
        if (ok) passed += 1;
      }
      const total = raw.cases.length;
      return finish(total ? passed / total : 0, passed, total, exactFailures, true);
    }
    if (raw.suites && typeof raw.suites === 'object' && !Array.isArray(raw.suites)) {
      let passed = 0;
      let total = 0;
      let exactFailures = 0;
      for (const suiteResult of Object.values(raw.suites)) {
        if (!suiteResult || typeof suiteResult !== 'object') throw input();
        const okCount = suiteResult.ok;
        const suiteTotal = suiteResult.total;
        if (!integer(okCount) || !integer(suiteTotal) || suiteTotal < 0 || okCount < 0 || okCount > suiteTotal) throw input();
        passed += okCount;
        total += suiteTotal;
        for (const testCase of suiteResult.casos ?? []) {
          if (Array.isArray(testCase?.diferencias) && testCase.diferencias.length) exactFailures += 1;
        }
      }
      if (!total) throw input();
      const gatePass = raw.resultado === undefined || raw.resultado === 'ok';
      return finish(passed / total, passed, total, exactFailures, gatePass);
    }
    const total = raw.casesTotal ?? raw.total;
    const passed = raw.casesPass ?? raw.passed;
    const exactFailures = raw.exactFailures ?? 0;
    if (!integer(total) || total <= 0 || !integer(exactFailures) || exactFailures < 0) throw input();
    if (passed !== undefined && (!integer(passed) || passed < 0 || passed > total)) throw input();
    if (passed === undefined && (typeof raw.score !== 'number' || !Number.isFinite(raw.score) || raw.score < 0 || raw.score > 1)) throw input();
    const score = passed !== undefined ? passed / total : raw.score;
    return finish(score, passed ?? Math.round(score * total), total, exactFailures, true);
  }
  // Default runner: the existing evals harness with its fake model, exactly
  // like `npm run evals`. Importable without side effects (lazy above). The
  // fake model does not consume candidate config — production callers that
  // need candidate-aware scoring inject runSelfEvals / per-call runEvals.
  async function defaultSelfEvalRunner(candidate, { minScore }) {
    const { runner, models } = await loadEvalsHarness();
    const casesDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'evals', 'cases');
    return runner.runEvaluation({ casosDir: casesDir, piso: minScore, modelo: models.getModel('fake') });
  }
  async function runEvalOutcome({ candidate, runEvals, suite, minScore }) {
    const runnerFn = runEvals ?? runSelfEvals;
    const usingDefault = !runnerFn;
    try {
      const raw = usingDefault
        ? await defaultSelfEvalRunner(candidate, { minScore })
        : await runnerFn(candidate);
      return await normalizeEvalOutcome(raw, {
        suite: suite ?? raw?.suite ?? (usingDefault ? 'evals-harness' : 'custom'), minScore,
      });
    } catch (err) {
      return { suite: suite ?? (usingDefault ? 'evals-harness' : 'custom'), score: 0,
        casesPass: 0, casesTotal: 0, exactFailures: 0, gate: 'fail',
        error: redactSecrets(String(err?.message ?? err)).slice(0, 200) };
    }
  }
  function prunePresence(db, projectSessionId, atMs, expired) {
    if (!Number.isFinite(atMs)) return;
    for (const [key, row] of Object.entries(db.presence)) {
      if (row.projectSessionId !== projectSessionId) continue;
      const seen = Date.parse(row.lastSeenAt ?? '');
      if (Number.isFinite(seen) && (atMs - seen) > PRESENCE_TTL_MS) {
        delete db.presence[key];
        expired?.push({ ...row });
      }
    }
  }
  function presenceView(row) {
    return {
      participantId: row.participantId, effectiveParticipantId: row.effectiveParticipantId,
      actor: row.actor ?? null, selfAsserted: Boolean(row.selfAsserted),
      projectSessionId: row.projectSessionId, runId: row.runId ?? null,
      role: row.role ?? null, lastSeenAt: row.lastSeenAt,
      ...(row.meta ? { meta: { ...row.meta } } : {}),
    };
  }
  function append(db, run, view, receipt) {
    const eventId = randomUUID();
    db.events[eventId] = { runId: run.id, at: now(), actor: view.source === 'runtime' ? (receipt.binding.adapter === 'opencode' ? 'opencode' : 'rack') : actor, view: { eventId, ...view }, receipt };
    run.events.push(eventId);
    return eventId;
  }
  function once(db, id, method, operation, args, apply) {
    if (operation === undefined) return apply();
    if (typeof operation !== 'string' || !token.test(operation)) throw input();
    const key = hash([actor, id, method, operation]), fingerprint = hash(args);
    const old = recordOf(db.operations, key);
    if (old) {
      if (old.fingerprint !== fingerprint) throw fail('E_CONFLICT', 'The operation already has different content.');
      return { value: old.value };
    }
    const result = apply();
    db.operations[key] = { fingerprint, value: result.value };
    return result;
  }
  function setupOf(db, projectSessionId) {
    const setup = recordOf(db.setups, projectSessionId);
    if (!setup) return undefined;
    const run = recordOf(db.runs, setup.runId);
    const event = recordOf(db.events, setup.eventId);
    if (run?.projectId !== projectSessionId || event?.runId !== setup.runId
        || event.view?.source !== 'system' || event.view?.kind !== 'project-ready') {
      throw fail('E_STATE', 'Invalid project setup binding.');
    }
    return setup;
  }
  function queueDotMessage(db, run, eventId) {
    if (completionTarget?.wakeOnMessages !== true || completionTarget.projectSessionId !== run.projectId) return false;
    const { projectSessionId, repo, pr } = completionTarget;
    const id = hash(['dot-message', projectSessionId, run.id, eventId]);
    if (recordOf(db.followups, id)) return false; // Keep the original destination.
    db.followups[id] = { id, runId: run.id, projectSessionId, repo, pr, eventId };
    return true;
  }
  function registerFollowup(runId, target, event, minRole) {
    if (!completionTarget) throw fail('E_POLICY', 'The local profile has no follow-up target.');
    const { projectSessionId, repo, pr } = completionTarget;
    const startedAt = emit.enabled ? performance.now() : 0;
    let createdRow = false;
    const value = tx((db) => {
      const run = runOf(db, runId);
      // Delegation/send-turn reservations are the editor-gated delegate path
      // (multiplayer matrix); OpenCode follow() passes no minRole (system).
      // A configured non-writer node cannot reserve new work (single writer).
      if (minRole) { assertRole(db, run, callerOf(undefined), minRole); assertWriter(run); }
      if (run.projectId !== projectSessionId) throw unavailable();
      const id = hash([projectSessionId, target]);
      const row = recordOf(db.followups, id);
      if (row && (row.runId !== runId || row.repo !== repo || row.pr !== pr)) {
        throw fail('E_CONFLICT', 'The follow-up is already bound to another run or target.');
      }
      if (row) return { value: { followupId: id } };
      db.followups[id] = { id, runId, projectSessionId, repo, pr, ...target };
      createdRow = true;
      return { value: { followupId: id }, changed: true };
    });
    if (event && emit.enabled) {
      emit(event.name, { runId, projectSessionId, ...(event.sessionId ? { sessionId: event.sessionId } : {}),
        ...(event.turn != null ? { turn: event.turn } : {}), followupId: value.followupId,
        outcome: createdRow ? 'created' : 'reused',
        attributes: { created: createdRow, ...(event.messageId ? { messageId: event.messageId } : {}) } }, startedAt);
    }
    return value;
  }
  // Variant rows live in their own table keyed by followup id; the followup
  // row itself keeps the plain {idempotencyKey} target shape so the existing
  // delegation/followup machinery (expectedFollowupId, ledger adoption)
  // treats variants exactly like first delegations.
  function variantRowsOf(db, runId, checkpointIndex) {
    return Object.values(db.variants)
      .filter((row) => row.runId === runId && row.checkpointIndex === checkpointIndex)
      .sort((a, b) => a.index - b.index);
  }
  function variantSelectionOf(db, runId, checkpointIndex) {
    return recordOf(db.operations, hash(['variant-select', runId, checkpointIndex]))?.value ?? null;
  }
  // --- Per-run budgets + exact-hash cache (COST-BUDGETS). Spend is derived
  // live from the journal receipts on every read (budget.mjs deriveSpend):
  // there is no counter store to drift. The only durable budget state is the
  // config on the run record (`budget`) and the first-marking pause record
  // (`budgetPause` + one journal event). A pause never touches receipts;
  // resume is a coordinator+ setBudget raise that no longer exhausts, which
  // clears the pause and appends the resume event in the same tx.
  function budgetRecordsOf(db, run) {
    return run.events.map((id) => recordOf(db.events, id)).filter(Boolean);
  }
  function haltViewOf(run) {
    return {
      runId: run.id, projectSessionId: run.projectId, halted: Boolean(run.halted),
      halt: run.halted
        ? { at: run.halted.at ?? null, by: run.halted.by ?? null, reason: run.halted.reason ?? null }
        : null,
    };
  }
  function budgetStateOf(db, run) {
    const records = budgetRecordsOf(db, run);
    let startedAtMs = Date.parse(run.createdAt ?? '');
    if (!Number.isFinite(startedAtMs)) startedAtMs = Date.parse(records[0]?.at ?? '');
    if (!Number.isFinite(startedAtMs)) startedAtMs = NaN;
    const spend = deriveSpend(records, { nowMs: Date.parse(now()), startedAtMs });
    const evaluated = evaluateBudget(normalizeBudget(run.budget ?? {}), spend);
    return {
      ...evaluated, runId: run.id, projectSessionId: run.projectId,
      paused: Boolean(run.budgetPause),
      pause: run.budgetPause
        ? { reason: run.budgetPause.reason, at: run.budgetPause.at,
            spend: { ...run.budgetPause.spend } }
        : null,
    };
  }
  function markBudgetPausedInTx(db, run, view) {
    if (run.budgetPause || !view.exhaustReason) return null;
    const at = now();
    const spend = { turns: view.spend.turns, wallMs: view.spend.wallMs,
      tokensReported: view.spend.tokensReported };
    run.budgetPause = { reason: view.exhaustReason, at, spend };
    append(db, run, { source: 'participant', to: 'coordinator',
      text: `budget:paused:${view.exhaustReason}` });
    return { reason: view.exhaustReason, at, spend, projectSessionId: run.projectId, runId: run.id };
  }
  function emitBudgetMarking(marking, startedAt) {
    if (!emit.enabled || !marking) return;
    const attributes = {
      dimension: marking.reason,
      ...(marking.spend.turns != null ? { spentTurns: marking.spend.turns } : {}),
      ...(marking.spend.wallMs != null ? { spentWallMs: marking.spend.wallMs } : {}),
      ...(marking.spend.tokensReported != null ? { spentTokensReported: marking.spend.tokensReported } : {}),
    };
    emit('budget.exhausted', { runId: marking.runId ?? undefined, projectSessionId: marking.projectSessionId,
      outcome: 'exhausted', attributes }, startedAt);
    emit('budget.paused', { runId: marking.runId ?? undefined, projectSessionId: marking.projectSessionId,
      outcome: 'paused', attributes }, startedAt);
    // Spending past the run budget is the high-risk 'spend' kind: the pause
    // IS the approve-required outcome, and resume needs the coordinator+
    // budget raise (no approval row is minted or consumed by pausing).
    const action = { kind: 'spend', runId: marking.runId ?? undefined,
      projectSessionId: marking.projectSessionId };
    auditSafetyDecision(evaluateSafetyPolicy(action), action, { emit, blocked: () => {} });
  }
  // --- Cross-node sync packet validation (DISTRIBUTED-RACK). The packet is
  // untrusted input (it crossed machines as a file): every record class is
  // shape-validated closed before any claim is honored, and integrity binds
  // twice — the canonical stateHash (the supervisor-relevant projection
  // shared with run-snapshots.mjs) plus a full-events hash over the exact
  // journal records, so tampering with non-canonical receipt extras also
  // refuses. Validation runs on a JSON-normalized clone so the hashes are
  // computed over exactly the bytes that were transported.
  const syncConflict = (message, extra = {}) => Object.assign(fail('E_CONFLICT', message), extra);
  const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  const closedKeys = (obj, allow) => isPlainObject(obj) && Object.keys(obj).every((key) => allow.includes(key));
  const isoStamp = (value) => typeof value === 'string' && value.length >= 1 && value.length <= 64
    && Number.isFinite(Date.parse(value));
  function validateSyncDecision(decision) {
    if (!closedKeys(decision, ['commentId', 'draftSha256', 'criterion', 'rationale', 'reference', 'verification', 'acceptedAt'])) throw input();
    if (!integer(decision.commentId) || decision.commentId < 1
        || typeof decision.draftSha256 !== 'string' || !sha256Hex.test(decision.draftSha256)
        || typeof decision.criterion !== 'string' || !decision.criterion.trim() || decision.criterion.length > 12000) throw input();
    for (const key of ['rationale', 'reference', 'verification']) {
      if (decision[key] !== undefined && (typeof decision[key] !== 'string' || !decision[key].trim() || decision[key].length > 12000)) throw input();
    }
    if (decision.acceptedAt !== undefined && !isoStamp(decision.acceptedAt)) throw input();
  }
  // Receipt tokens naming (UPSTREAM-VISIBILITY): a receipt's own
  // `tokensReported` is the PER-DELEGATION upstream report for that one
  // turn (complete usage only; absent/null = unreported, never estimated).
  // It is NOT the run-level spend: that cumulative is derived live by
  // budget.mjs deriveSpend and surfaces as spend.tokensReported /
  // budgetPause.spend.tokensReported, and in telemetry marking attributes
  // as `spentTokensReported`. Same derivation source, different layer —
  // never conflate the per-turn receipt field with the run-level spend.
  function validateSyncViewReceipt(receipt) {
    if (!closedKeys(receipt, ['execution', 'exitCode', 'verification', 'scope', 'tokensReported'])) throw input();
    if (!['not_observed', 'exited', 'signaled', 'blocked', 'terminal_unknown'].includes(receipt.execution)) throw input();
    if (!(receipt.exitCode === null || integer(receipt.exitCode))) throw input();
    if (receipt.tokensReported !== undefined
      && !(receipt.tokensReported === null || (integer(receipt.tokensReported) && receipt.tokensReported >= 0))) throw input();
    if (!['not_verified', 'passed', 'failed', 'stale'].includes(receipt.verification)) throw input();
    if (receipt.scope !== undefined && (typeof receipt.scope !== 'string' || receipt.scope.length > 256)) throw input();
  }
  function validateSyncReceipt(receipt) {
    if (!isPlainObject(receipt)) throw input();
    const binding = receipt.binding;
    if (!closedKeys(binding, ['adapter', 'sessionId', 'turn', 'messageId'])) throw input();
    if (typeof binding.adapter !== 'string' || !binding.adapter || binding.adapter.length > 64
        || typeof binding.sessionId !== 'string' || !binding.sessionId || binding.sessionId.length > 128) throw input();
    if (binding.adapter === 'opencode') {
      if (!openCodeSessionId.test(binding.sessionId) || typeof binding.messageId !== 'string'
          || !openCodeMessageId.test(binding.messageId) || binding.turn !== undefined) throw input();
    } else if (binding.adapter === 'agent-rack') {
      if (!session.test(binding.sessionId) || !integer(binding.turn) || binding.turn < 1 || binding.messageId !== undefined) throw input();
    } else {
      if (binding.turn !== undefined && (!integer(binding.turn) || binding.turn < 1)) throw input();
      if (binding.messageId !== undefined && (typeof binding.messageId !== 'string' || !binding.messageId || binding.messageId.length > 128)) throw input();
    }
    if (receipt.receiptId !== undefined && (typeof receipt.receiptId !== 'string' || !uuid.test(receipt.receiptId))) throw input();
    if (receipt.attemptId !== undefined && (typeof receipt.attemptId !== 'string' || !uuid.test(receipt.attemptId))) throw input();
    for (const key of ['status', 'rackStatus', 'execution']) {
      if (receipt[key] !== undefined && (typeof receipt[key] !== 'string' || receipt[key].length > 64)) throw input();
    }
    if (receipt.exitCode !== undefined && !(receipt.exitCode === null || integer(receipt.exitCode))) throw input();
    // Per-delegation upstream report (see validateSyncViewReceipt naming
    // note): optional, integer >= 0 or null; absent = unreported.
    if (receipt.tokensReported !== undefined
      && !(receipt.tokensReported === null || (integer(receipt.tokensReported) && receipt.tokensReported >= 0))) throw input();
  }
  function validateSyncEventRecord(record, runId) {
    if (!closedKeys(record, ['runId', 'at', 'actor', 'view', 'receipt'])) throw input();
    if (record.runId !== runId || !isoStamp(record.at)) throw input();
    if (record.actor !== undefined && record.actor !== null
        && (typeof record.actor !== 'string' || record.actor.length > 128)) throw input();
    const view = record.view;
    if (!closedKeys(view, ['eventId', 'source', 'kind', 'text', 'to', 'replyTo', 'receipt', 'decision'])) throw input();
    if (typeof view.eventId !== 'string' || !uuid.test(view.eventId)) throw input();
    if (!['participant', 'runtime', 'system'].includes(view.source)) throw input();
    if (view.kind !== undefined && (typeof view.kind !== 'string' || view.kind.length > 64)) throw input();
    if (view.text !== undefined && (typeof view.text !== 'string' || view.text.length > 12000)) throw input();
    if (view.to !== undefined && (typeof view.to !== 'string' || !token.test(view.to))) throw input();
    if (view.replyTo !== undefined && view.replyTo !== null
        && (typeof view.replyTo !== 'string' || !uuid.test(view.replyTo))) throw input();
    if (view.receipt !== undefined) validateSyncViewReceipt(view.receipt);
    if (view.decision !== undefined) {
      if (view.source !== 'participant') throw input();
      validateSyncDecision(view.decision);
    }
    if (view.source === 'runtime') {
      validateSyncReceipt(record.receipt);
      if (!view.receipt) throw input();
    } else if (record.receipt !== undefined && record.receipt !== null) throw input();
  }
  function syncFollowupClass(followup) {
    if (!closedKeys(followup, ['id', 'runId', 'projectSessionId', 'repo', 'pr', 'idempotencyKey', 'kind', 'sessionId', 'turn', 'messageId', 'eventId'])) throw input();
    if (followup.runId !== undefined && (typeof followup.runId !== 'string' || !uuid.test(followup.runId))) throw input();
    if (followup.projectSessionId !== undefined && (typeof followup.projectSessionId !== 'string' || !uuid.test(followup.projectSessionId))) throw input();
    if (followup.repo !== undefined && (typeof followup.repo !== 'string'
        || !/^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_.-]{1,100}$/i.test(followup.repo))) throw input();
    if (followup.pr !== undefined && (!integer(followup.pr) || followup.pr < 1)) throw input();
    if (followup.kind === 'send-turn') {
      if (typeof followup.sessionId === 'string' && session.test(followup.sessionId)
          && integer(followup.turn) && followup.turn >= 1
          && followup.idempotencyKey === undefined && followup.messageId === undefined && followup.eventId === undefined) return 'send-turn';
      throw input();
    }
    if (followup.kind !== undefined) throw input();
    if (followup.idempotencyKey !== undefined) {
      if (typeof followup.idempotencyKey !== 'string' || !variantKeyPattern.test(followup.idempotencyKey)
          || followup.sessionId !== undefined || followup.messageId !== undefined
          || followup.turn !== undefined || followup.eventId !== undefined) throw input();
      return 'delegation';
    }
    if (followup.eventId !== undefined) {
      if (typeof followup.eventId !== 'string' || !uuid.test(followup.eventId)
          || followup.sessionId !== undefined || followup.messageId !== undefined || followup.turn !== undefined) throw input();
      return 'dot';
    }
    if (followup.sessionId !== undefined && followup.messageId !== undefined) {
      if (!openCodeSessionId.test(followup.sessionId) || !openCodeMessageId.test(followup.messageId)
          || followup.turn !== undefined) throw input();
      return 'opencode';
    }
    throw input();
  }
  function validateSyncGrants(grants) {
    if (!Array.isArray(grants) || grants.length > 1000) throw input();
    for (const grant of grants) {
      if (!closedKeys(grant, ['participantId', 'role', 'grantedBy', 'grantedAt'])) throw input();
      if (typeof grant.participantId !== 'string' || !token.test(grant.participantId) || !RUN_ROLES.includes(grant.role)) throw input();
      if (grant.grantedBy !== undefined && grant.grantedBy !== null
          && (typeof grant.grantedBy !== 'string' || !token.test(grant.grantedBy))) throw input();
      if (grant.grantedAt !== undefined && grant.grantedAt !== null && !isoStamp(grant.grantedAt)) throw input();
    }
  }
  function validateSyncVariants(variants) {
    if (!Array.isArray(variants) || variants.length > 64) throw input();
    for (const variant of variants) {
      if (!closedKeys(variant, ['checkpointIndex', 'count', 'baseKey', 'budget', 'spawnedAt', 'exhausted', 'selection'])) throw input();
      if (!integer(variant.checkpointIndex) || variant.checkpointIndex < 0
          || !integer(variant.count) || variant.count < 2 || variant.count > 8) throw input();
      if (typeof variant.baseKey !== 'string' || !variantKeyPattern.test(variant.baseKey)
          || variantIdempotencyKey(variant.baseKey, 7).length > 128) throw input();
      variantBudgetOf(variant.budget);
      if (variant.spawnedAt !== undefined && variant.spawnedAt !== null && !isoStamp(variant.spawnedAt)) throw input();
      if (variant.exhausted !== undefined) {
        if (!Array.isArray(variant.exhausted) || variant.exhausted.length > 8) throw input();
        for (const exhausted of variant.exhausted) {
          if (!closedKeys(exhausted, ['index', 'exhaustReason', 'exhaustedAt', 'exhaustedTurnCount', 'exhaustedWallMs'])) throw input();
          if (!integer(exhausted.index) || exhausted.index < 0 || exhausted.index > 7
              || typeof exhausted.exhaustReason !== 'string' || !exhausted.exhaustReason) throw input();
          if (exhausted.exhaustedAt !== undefined && exhausted.exhaustedAt !== null && !isoStamp(exhausted.exhaustedAt)) throw input();
          if (exhausted.exhaustedTurnCount !== undefined && (!integer(exhausted.exhaustedTurnCount) || exhausted.exhaustedTurnCount < 0)) throw input();
          if (exhausted.exhaustedWallMs !== undefined && (!integer(exhausted.exhaustedWallMs) || exhausted.exhaustedWallMs < 0)) throw input();
        }
      }
      if (variant.selection !== undefined && variant.selection !== null) {
        if (!closedKeys(variant.selection, ['winnerIndex', 'selectedAt'])) throw input();
        if (!integer(variant.selection.winnerIndex) || variant.selection.winnerIndex < 0 || variant.selection.winnerIndex > 7) throw input();
        if (variant.selection.selectedAt !== undefined && variant.selection.selectedAt !== null && !isoStamp(variant.selection.selectedAt)) throw input();
      }
    }
  }
  function validateSyncPacket(raw) {
    if (!closedKeys(raw, ['schemaVersion', 'kind', 'runId', 'projectSessionId', 'stateHash', 'atEventId',
      'includedEventIds', 'capturedAt', 'forkedFrom', 'events', 'followups', 'grants', 'variants', 'delivery', 'runMeta', 'sync'])) throw input();
    if (raw.schemaVersion !== 1 || raw.kind !== 'silka-run-sync') throw input();
    assertUuid(raw.runId);
    assertUuid(raw.projectSessionId);
    if (typeof raw.stateHash !== 'string' || !sha256Hex.test(raw.stateHash)) throw input();
    const sync = raw.sync;
    if (!closedKeys(sync, ['nodeId', 'exportedAt', 'writerNodeId', 'writeEpoch', 'fromEventId', 'stateHash', 'eventsHash', 'eventCount'])) throw input();
    if (sync.nodeId !== undefined && sync.nodeId !== null
        && (typeof sync.nodeId !== 'string' || !syncNodeIdPattern.test(sync.nodeId))) throw input();
    if (sync.exportedAt !== undefined && sync.exportedAt !== null && !isoStamp(sync.exportedAt)) throw input();
    if (sync.writerNodeId !== undefined && sync.writerNodeId !== null
        && (typeof sync.writerNodeId !== 'string' || !syncNodeIdPattern.test(sync.writerNodeId))) throw input();
    if (!integer(sync.writeEpoch) || sync.writeEpoch < 0) throw input();
    if (sync.writeEpoch > 0 && !sync.writerNodeId) throw input();
    if (sync.fromEventId !== undefined && sync.fromEventId !== null
        && (typeof sync.fromEventId !== 'string' || !uuid.test(sync.fromEventId))) throw input();
    if (typeof sync.stateHash !== 'string' || !sha256Hex.test(sync.stateHash)
        || typeof sync.eventsHash !== 'string' || !sha256Hex.test(sync.eventsHash)) throw input();
    if (!Array.isArray(raw.events) || raw.events.length > 100000 || sync.eventCount !== raw.events.length) throw input();
    let packet;
    try { packet = JSON.parse(JSON.stringify(raw)); } catch { throw input(); }
    const seen = new Set();
    for (const record of packet.events) {
      validateSyncEventRecord(record, packet.runId);
      if (seen.has(record.view.eventId)) throw input();
      seen.add(record.view.eventId);
    }
    const lastId = packet.events.length ? packet.events[packet.events.length - 1].view.eventId : null;
    if (packet.atEventId !== undefined && packet.atEventId !== null
        && (typeof packet.atEventId !== 'string' || !uuid.test(packet.atEventId))) throw input();
    if (packet.atEventId !== undefined && (packet.atEventId ?? null) !== lastId) throw input();
    if ((packet.sync.fromEventId ?? null) !== lastId && packet.sync.fromEventId !== undefined) throw input();
    if (packet.includedEventIds !== undefined
        && (!Array.isArray(packet.includedEventIds) || packet.includedEventIds.length !== packet.events.length
          || packet.includedEventIds.some((id, i) => id !== packet.events[i].view.eventId))) throw input();
    if (packet.forkedFrom !== undefined && packet.forkedFrom !== null) {
      const forkedFrom = packet.forkedFrom;
      if (!closedKeys(forkedFrom, ['runId', 'eventId', 'stateHash', 'at', 'eventCount'])
          || typeof forkedFrom.runId !== 'string' || !uuid.test(forkedFrom.runId)
          || typeof forkedFrom.eventId !== 'string' || !uuid.test(forkedFrom.eventId)
          || typeof forkedFrom.stateHash !== 'string' || !sha256Hex.test(forkedFrom.stateHash)
          || !isoStamp(forkedFrom.at) || !integer(forkedFrom.eventCount) || forkedFrom.eventCount < 0) throw input();
    }
    const recomputed = stateHashForEvents(packet.events, packet.projectSessionId);
    if (recomputed !== packet.stateHash || recomputed !== packet.sync.stateHash) {
      throw syncConflict('Sync packet state hash mismatch.');
    }
    if (hash(packet.events) !== packet.sync.eventsHash) {
      throw syncConflict('Sync packet events hash mismatch.');
    }
    packet.followups ??= [];
    packet.grants ??= [];
    packet.variants ??= [];
    if (!Array.isArray(packet.followups) || packet.followups.length > 10000) throw input();
    for (const followup of packet.followups) {
      syncFollowupClass(followup);
      if (followup.runId !== undefined && followup.runId !== packet.runId) throw input();
      if (followup.projectSessionId !== undefined && followup.projectSessionId !== packet.projectSessionId) throw input();
    }
    validateSyncGrants(packet.grants);
    validateSyncVariants(packet.variants);
    const meta = packet.runMeta;
    if (!closedKeys(meta, ['createdAt', 'schedulerConfig', 'budget', 'halted'])) throw input();
    if (meta.createdAt !== undefined && meta.createdAt !== null && !isoStamp(meta.createdAt)) throw input();
    if (meta.schedulerConfig !== undefined && meta.schedulerConfig !== null) normalizeSchedulerConfig(meta.schedulerConfig);
    if (meta.budget !== undefined && meta.budget !== null) normalizeBudget(meta.budget);
    if (meta.halted !== undefined && meta.halted !== null) {
      if (!closedKeys(meta.halted, ['at', 'by', 'reason']) || !isoStamp(meta.halted.at)
          || typeof meta.halted.by !== 'string' || !meta.halted.by || meta.halted.by.length > 128
          || (meta.halted.reason !== undefined && (typeof meta.halted.reason !== 'string' || meta.halted.reason.length > 256))) throw input();
    }
    return packet;
  }

  return {
    // Process-local change subscription for this store directory (any
    // instance in this process writing commits notifies). Returns an
    // unsubscribe function. See watch-wake.mjs for cross-process wakeups.
    subscribe(listener) {
      if (typeof listener !== 'function') throw input();
      const listeners = changeListenersFor(directory);
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    setup(args) {
      fields(args, ['projectSessionId']);
      const { projectSessionId } = args;
      assertUuid(projectSessionId);
      authorize(projectSessionId);
      return tx((db) => {
        const old = setupOf(db, projectSessionId);
        if (old) {
          const queued = queueDotMessage(db, db.runs[old.runId], old.eventId);
          return { value: old, changed: queued };
        }
        const runId = randomUUID();
        const run = db.runs[runId] = { id: runId, projectId: projectSessionId, events: [], createdAt: now() };
        seedWriter(run);
        const eventId = append(db, run, { source: 'system', kind: 'project-ready', to: 'dot',
          text: 'Persistent Runs is configured for this project.' });
        const setup = db.setups[projectSessionId] = { runId, eventId };
        queueDotMessage(db, run, eventId);
        return { value: setup, changed: true };
      });
    },
    findSetup(args) {
      fields(args, ['projectSessionId']);
      const { projectSessionId } = args;
      assertUuid(projectSessionId);
      authorize(projectSessionId);
      return tx((db) => ({ value: setupOf(db, projectSessionId) ?? null }));
    },
    reserveDelegation(runId, projectSessionId, idempotencyKey) {
      if (projectSessionId !== completionTarget?.projectSessionId) throw unavailable();
      if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(idempotencyKey)) throw input();
      return registerFollowup(runId, { idempotencyKey }, { name: 'run.delegation_reserved' }, 'editor');
    },
    // A send-turn reservation binds the exact turn the send will create.
    // The target shape carries sessionId+turn (plus the kind marker), so its
    // hash cannot collide with first-delegation ({idempotencyKey}) or
    // OpenCode ({sessionId, messageId}) rows; reserving the same
    // (run, session, turn) again returns the same row via registerFollowup.
    reserveSendTurn(runId, projectSessionId, sessionId, turn) {
      if (projectSessionId !== completionTarget?.projectSessionId) throw unavailable();
      if (typeof sessionId !== 'string' || !session.test(sessionId)
          || !integer(turn) || turn < 1) throw input();
      return registerFollowup(runId, { kind: 'send-turn', sessionId, turn },
        { name: 'run.send_turn_reserved', sessionId, turn }, 'editor');
    },
    // Reserve N sibling variant follow-ups for one checkpoint. Idempotent:
    // replaying with the same shape returns the same rows (created=false);
    // a different count/baseKey/budget for an already-spawned checkpoint is
    // E_CONFLICT. Session creation stays with the existing delegate path,
    // called once per variant idempotency key.
    spawnVariants(args) {
      fields(args, ['runId', 'projectSessionId', 'checkpointIndex', 'count', 'budget', 'baseKey', 'participantId'],
        ['runId', 'projectSessionId', 'checkpointIndex', 'count']);
      const { runId, projectSessionId, checkpointIndex, count } = args;
      assertUuid(runId);
      if (projectSessionId !== completionTarget?.projectSessionId) throw unavailable();
      if (!integer(checkpointIndex) || checkpointIndex < 0
          || !integer(count) || count < 2 || count > 8) throw input();
      const budget = variantBudgetOf(args.budget);
      const baseKey = args.baseKey ?? variantBaseKey(runId, checkpointIndex);
      if (typeof baseKey !== 'string' || !variantKeyPattern.test(baseKey)
          || variantIdempotencyKey(baseKey, 7).length > 128) throw input();
      const { repo, pr } = completionTarget;
      const startedAt = emit.enabled ? performance.now() : 0;
      const value = tx((db) => {
        const run = runOf(db, runId);
        if (run.projectId !== projectSessionId) throw unavailable();
        assertRole(db, run, callerOf(args.participantId), 'editor');
        assertWriter(run);
        const existing = variantRowsOf(db, runId, checkpointIndex);
        if (existing.length) {
          const first = existing[0];
          if (first.count !== count || first.baseKey !== baseKey
              || !sameVariantBudget(first.budget, budget)) {
            throw fail('E_CONFLICT', 'This checkpoint already spawned variants with a different shape.');
          }
        }
        const alreadySpawned = existing.length === count;
        const variants = [];
        let anyCreated = false;
        for (let index = 0; index < count; index += 1) {
          const idempotencyKey = variantIdempotencyKey(baseKey, index);
          const followupId = hash([projectSessionId, { idempotencyKey }]);
          const followup = recordOf(db.followups, followupId);
          if (followup && (followup.runId !== runId || followup.repo !== repo || followup.pr !== pr)) {
            throw fail('E_CONFLICT', 'The variant follow-up is already bound to another run or target.');
          }
          let created = false;
          if (!followup) {
            db.followups[followupId] = { id: followupId, runId, projectSessionId, repo, pr, idempotencyKey };
            created = true;
          }
          const row = recordOf(db.variants, followupId);
          if (!row) {
            db.variants[followupId] = { id: followupId, runId, checkpointIndex, index, count,
              baseKey, idempotencyKey, projectSessionId, budget: { ...budget }, spawnedAt: now() };
            created = true;
          } else if (row.runId !== runId || row.checkpointIndex !== checkpointIndex || row.index !== index) {
            throw fail('E_CONFLICT', 'The variant follow-up is already bound to another checkpoint or index.');
          }
          anyCreated ||= created;
          variants.push({ index, idempotencyKey, followupId, created, budget: { ...budget },
            exhausted: Boolean(row?.exhaustedAt) });
        }
        return { value: { runId, checkpointIndex, count, baseKey, alreadySpawned, variants },
          changed: anyCreated };
      });
      const resolved = value.variants.map((variant) => ({
        ...variant,
        sessionId: findRackSession
          ? findRackSession(projectSessionId, variant.idempotencyKey, variant.followupId) ?? null
          : null,
      }));
      if (emit.enabled) {
        for (const variant of resolved) {
          emit('run.variant_spawned', { runId, projectSessionId,
            ...(variant.sessionId ? { sessionId: variant.sessionId } : {}),
            followupId: variant.followupId, outcome: variant.created ? 'created' : 'reused',
            attributes: { checkpointIndex, variantIndex: variant.index, variantCount: count,
              created: variant.created } }, startedAt);
        }
      }
      return { ...value, variants: resolved };
    },
    listVariants(args) {
      fields(args, ['runId', 'checkpointIndex']);
      const { runId, checkpointIndex } = args;
      assertUuid(runId);
      if (!integer(checkpointIndex) || checkpointIndex < 0) throw input();
      const { variants, selection } = tx((db) => {
        const run = runOf(db, runId);
        return { value: {
          variants: variantRowsOf(db, runId, checkpointIndex).map((row) => ({ ...row, budget: { ...row.budget } })),
          selection: variantSelectionOf(db, runId, checkpointIndex) ? { ...variantSelectionOf(db, runId, checkpointIndex) } : null,
        }, projectSessionId: run.projectId };
      });
      return {
        runId, checkpointIndex,
        variants: variants.map((row) => ({
          index: row.index, followupId: row.id, idempotencyKey: row.idempotencyKey,
          checkpointIndex: row.checkpointIndex, count: row.count, baseKey: row.baseKey,
          budget: row.budget, spawnedAt: row.spawnedAt,
          exhausted: Boolean(row.exhaustedAt),
          ...(row.exhaustedAt ? { exhaustedAt: row.exhaustedAt, exhaustReason: row.exhaustReason } : {}),
          sessionId: findRackSession
            ? findRackSession(row.projectSessionId, row.idempotencyKey, row.id) ?? null
            : null,
        })),
        selection,
      };
    },
    // Authoritative budget claim: recorded only when the observed counts
    // actually exceed the stored budget (turns first, then wall-clock).
    // Idempotent: replaying returns the stored marking; within budget is a
    // no-op that records nothing. First marking emits run.variant_exhausted.
    markVariantExhausted(args) {
      fields(args, ['runId', 'projectSessionId', 'checkpointIndex', 'index', 'turnCount', 'wallMs'],
        ['runId', 'projectSessionId', 'checkpointIndex', 'index']);
      const { runId, projectSessionId, checkpointIndex, index, turnCount, wallMs } = args;
      assertUuid(runId);
      if (projectSessionId !== completionTarget?.projectSessionId) throw unavailable();
      if (!integer(checkpointIndex) || checkpointIndex < 0
          || !integer(index) || index < 0 || index > 7
          || (turnCount !== undefined && (!integer(turnCount) || turnCount < 0))
          || (wallMs !== undefined && (!integer(wallMs) || wallMs < 0))) throw input();
      const startedAt = emit.enabled ? performance.now() : 0;
      let marking;
      const value = tx((db) => {
        const run = runOf(db, runId);
        if (run.projectId !== projectSessionId) throw unavailable();
        const row = variantRowsOf(db, runId, checkpointIndex).find((r) => r.index === index);
        if (!row) throw unavailable();
        if (row.exhaustedAt) {
          return { value: { exhausted: true, alreadyExhausted: true, index, checkpointIndex,
            exhaustReason: row.exhaustReason } };
        }
        const budget = row.budget ?? {};
        const reason = budget.maxTurns != null && turnCount != null && turnCount > budget.maxTurns
          ? 'turns'
          : budget.maxWallMs != null && wallMs != null && wallMs > budget.maxWallMs ? 'wall-clock' : null;
        if (!reason) return { value: { exhausted: false, alreadyExhausted: false, index, checkpointIndex } };
        row.exhaustedAt = now();
        row.exhaustReason = reason;
        if (turnCount != null) row.exhaustedTurnCount = turnCount;
        if (wallMs != null) row.exhaustedWallMs = wallMs;
        marking = { followupId: row.id, reason };
        return { value: { exhausted: true, alreadyExhausted: false, index, checkpointIndex,
          exhaustReason: reason,
          ...(turnCount != null ? { turnCount } : {}), ...(wallMs != null ? { wallMs } : {}) },
          changed: true };
      });
      if (emit.enabled && marking) {
        emit('run.variant_exhausted', { runId, projectSessionId, followupId: marking.followupId,
          outcome: 'exhausted',
          attributes: { checkpointIndex, variantIndex: index, exhaustReason: marking.reason,
            ...(turnCount != null ? { turnCount } : {}), ...(wallMs != null ? { wallMs } : {}) } }, startedAt);
      }
      return value;
    },
    // Send guard threaded into delegation.send: only tracked variant
    // follow-ups are checked; every other session (followupId undefined or a
    // plain delegation/send-turn row) passes untouched.
    assertVariantSendable(followupId) {
      if (typeof followupId !== 'string') return true;
      return tx((db) => {
        const row = recordOf(db.variants, followupId);
        if (row?.exhaustedAt) {
          throw fail('E_BUDGET_EXHAUSTED', 'This variant exhausted its budget and cannot receive further turns.');
        }
        return { value: true };
      });
    },
    // One-time winner claim (operations-table pattern of acceptDecision):
    // key hash(['variant-select', runId, checkpointIndex]); identical replay
    // returns the same winner, a different winner is E_CONFLICT, and an
    // exhausted variant can never be selected. Emits only on first claim.
    selectVariant(args) {
      fields(args, ['runId', 'projectSessionId', 'checkpointIndex', 'winnerIndex', 'participantId'],
        ['runId', 'projectSessionId', 'checkpointIndex', 'winnerIndex']);
      const { runId, projectSessionId, checkpointIndex, winnerIndex } = args;
      assertUuid(runId);
      if (projectSessionId !== completionTarget?.projectSessionId) throw unavailable();
      if (!integer(checkpointIndex) || checkpointIndex < 0
          || !integer(winnerIndex) || winnerIndex < 0 || winnerIndex > 7) throw input();
      const startedAt = emit.enabled ? performance.now() : 0;
      let claimed;
      const value = tx((db) => {
        const run = runOf(db, runId);
        if (run.projectId !== projectSessionId) throw unavailable();
        // Variant selection is a coordinator claim: role + live-holder gate.
        const caller = callerOf(args.participantId);
        assertRole(db, run, caller, 'coordinator');
        assertHolder(db, run, caller, Date.parse(now()));
        assertWriter(run);
        const rows = variantRowsOf(db, runId, checkpointIndex);
        if (!rows.length) throw unavailable();
        const winner = rows.find((r) => r.index === winnerIndex);
        if (!winner) throw input();
        if (winner.exhaustedAt) {
          throw fail('E_BUDGET_EXHAUSTED', 'An exhausted variant cannot be selected.');
        }
        const key = hash(['variant-select', runId, checkpointIndex]);
        const fingerprint = hash([winnerIndex, winner.id]);
        const old = recordOf(db.operations, key);
        if (old) {
          if (old.fingerprint !== fingerprint) {
            throw fail('E_CONFLICT', 'A different variant was already selected for this checkpoint.');
          }
          return { value: { ...old.value, alreadySelected: true } };
        }
        const selection = { winnerIndex, followupId: winner.id, checkpointIndex, selectedAt: now() };
        db.operations[key] = { fingerprint, value: selection };
        claimed = selection;
        return { value: { ...selection, alreadySelected: false }, changed: true };
      });
      if (emit.enabled && claimed) {
        emit('run.variant_selected', { runId, projectSessionId, followupId: claimed.followupId,
          outcome: 'selected',
          attributes: { checkpointIndex, winnerIndex, created: true } }, startedAt);
      }
      return value;
    },
    follow(args) {
      fields(args, ['runId', 'sessionId', 'messageId']);
      if (!observeOpenCode) throw fail('E_POLICY', 'OpenCode observation is not configured.');
      const { runId, sessionId, messageId } = args;
      if (typeof sessionId !== 'string' || !openCodeSessionId.test(sessionId)
        || typeof messageId !== 'string' || !openCodeMessageId.test(messageId)) throw input();
      return registerFollowup(runId, { sessionId, messageId },
        { name: 'run.followup_registered', sessionId, messageId });
    },
    followups(args = {}) {
      fields(args, []);
      if (!completionTarget) throw fail('E_POLICY', 'The local profile has no follow-up target.');
      const { projectSessionId, repo, pr } = completionTarget;
      authorize(projectSessionId);
      const rows = tx((db) => ({ value: Object.values(db.followups).filter((row) =>
        row.projectSessionId === projectSessionId && row.repo === repo && row.pr === pr
        && (!row.eventId || completionTarget.wakeOnMessages === true)) }));
      // Destination reporting (connectors slice, additive): the listing
      // names the delivery connector id (default 'github' for pre-connector
      // profiles) per row and on the target, so operators/agents can see
      // WHERE a follow-up will be delivered. connectorOptions (e.g. a
      // webhook URL) are deliberately stripped here: this listing is an
      // agent-facing surface and destinations are operator plumbing —
      // agents see the connector id, never URLs or credentials.
      const connector = completionTarget.connector ?? 'github';
      const targets = rows.map(({ id, runId, idempotencyKey, sessionId, messageId, turn, eventId }) => {
        if (eventId) return { id, runId, projectSessionId, eventId, connector };
        const resolved = idempotencyKey ? findRackSession(projectSessionId, idempotencyKey, id) : sessionId;
        return { id, runId, projectSessionId, connector, sessionId: resolved ?? null,
          ...(messageId ? { messageId } : { turn: turn ?? 1 }) };
      });
      const { connectorOptions: _stripped, ...listingTarget } = completionTarget;
      return { target: { ...listingTarget, connector }, targets };
    },
    open(args, operation) {
      fields(args, ['projectSessionId', 'priority', 'wake', 'budget'], ['projectSessionId']);
      const { projectSessionId } = args;
      assertUuid(projectSessionId);
      authorize(projectSessionId);
      // Scheduler seed (additive, validated at open time with field-named
      // errors): honored on creation; an operation-id replay returns the
      // existing run under the existing once() semantics (use
      // setSchedulerConfig to seed a run that already exists).
      const config = (args.priority !== undefined || args.wake !== undefined)
        ? normalizeSchedulerConfig({ priority: args.priority, wake: args.wake }) : null;
      // Budget seed: explicit arg wins; otherwise the per-project default
      // injected at construction (connector settings.defaultBudget).
      const budget = args.budget !== undefined
        ? normalizeBudget(args.budget) : { ...defaultRunBudget };
      return tx((db) => once(db, projectSessionId, 'open', operation, [], () => {
        const runId = randomUUID();
        const run = { id: runId, projectId: projectSessionId, events: [], createdAt: now() };
        seedWriter(run);
        if (config) run.schedulerConfig = { priority: config.priority, wake: config.wake };
        if (hasBudget(budget)) run.budget = { ...budget };
        db.runs[runId] = run;
        return { value: { runId }, changed: true };
      }));
    },
    // Discovery for the multi-mission scheduler: every run of one authorized
    // project with its stored scheduler config + state (read-only tx: no
    // write, no notification). Runs without a stored config report defaults
    // with hasConfig=false so callers can apply explicit-config fallbacks.
    listSchedulerRuns(args) {
      fields(args, ['projectSessionId']);
      const { projectSessionId } = args;
      assertUuid(projectSessionId);
      authorize(projectSessionId);
      return tx((db) => ({
        value: {
          projectSessionId,
          runs: Object.values(db.runs)
            .filter((run) => run.projectId === projectSessionId)
            .sort((a, b) => String(a.id).localeCompare(String(b.id)))
            .map((run) => {
              const config = schedulerConfigOf(run);
              return {
                runId: run.id, projectSessionId,
                priority: config?.priority ?? 0,
                wake: config?.wake ?? normalizeWakeConfig(undefined),
                hasConfig: Boolean(config),
                state: schedulerStateOf(run),
              };
            }),
        },
      }));
    },
    // Seed/replace one run's scheduler config (the seed path for runs opened
    // before open() carried priority/wake). Whole-config replace with the
    // same normalization as open(); unchanged rewrites do not write.
    setSchedulerConfig(args) {
      fields(args, ['runId', 'priority', 'wake', 'participantId'], ['runId']);
      assertUuid(args.runId);
      if (args.priority === undefined && args.wake === undefined) {
        throw schedulerFieldError('priority', 'setSchedulerConfig requires priority and/or wake');
      }
      const config = normalizeSchedulerConfig({ priority: args.priority, wake: args.wake });
      const stored = { priority: config.priority, wake: config.wake };
      return tx((db) => {
        const run = runOf(db, args.runId);
        // Scheduler config is a coordinator action: role + live-holder gate.
        const caller = callerOf(args.participantId);
        assertRole(db, run, caller, 'coordinator');
        assertHolder(db, run, caller, Date.parse(now()));
        assertWriter(run);
        const changed = JSON.stringify(run.schedulerConfig ?? null) !== JSON.stringify(stored);
        if (changed) run.schedulerConfig = stored;
        return { value: { runId: run.id, priority: stored.priority, wake: stored.wake }, changed };
      });
    },
    // --- Per-run budgets (COST-BUDGETS). budgetState is a live derivation
    // from journal receipts (see budgetStateOf); setBudget is coordinator+
    // with the holder gate (mirror setSchedulerConfig) and is the resume op:
    // a raise that no longer exhausts clears budgetPause + appends the
    // resume event in the same tx. markBudgetPaused is the supervisor's
    // first-marking claim (idempotent; no-op within budget).
    budgetState(args) {
      fields(args, ['runId'], ['runId']);
      assertUuid(args.runId);
      return tx((db) => ({ value: budgetStateOf(db, runOf(db, args.runId)) }));
    },
    setBudget(args) {
      fields(args, ['runId', 'budget', 'participantId'], ['runId', 'budget']);
      assertUuid(args.runId);
      const budget = normalizeBudget(args.budget);
      const caller = callerOf(args.participantId);
      const startedAt = emit.enabled ? performance.now() : 0;
      let resumedInfo;
      const value = tx((db) => {
        const run = runOf(db, args.runId);
        assertRole(db, run, caller, 'coordinator');
        assertHolder(db, run, caller, Date.parse(now()));
        assertWriter(run);
        const changedBudget = JSON.stringify(run.budget ?? {}) !== JSON.stringify(budget);
        const previousReason = run.budgetPause?.reason ?? null;
        let next = changedBudget ? budget : (run.budget ?? {});
        if (hasBudget(next)) run.budget = { ...next }; else delete run.budget;
        let view = budgetStateOf(db, run);
        let resumed = false;
        let changed = changedBudget;
        if (run.budgetPause && !view.exhausted) {
          delete run.budgetPause;
          append(db, run, { source: 'participant', to: 'coordinator',
            text: `budget:resumed:${previousReason ?? 'turns'}` });
          resumed = true;
          changed = true;
          resumedInfo = { reason: previousReason, projectSessionId: run.projectId };
          view = budgetStateOf(db, run);
        }
        return { value: { runId: run.id, projectSessionId: run.projectId,
          budget: { ...(run.budget ?? {}) }, resumed, ...view }, changed };
      });
      if (emit.enabled && resumedInfo) {
        emit('budget.resumed', { runId: args.runId, projectSessionId: resumedInfo.projectSessionId,
          outcome: 'resumed',
          attributes: { ...(resumedInfo.reason ? { dimension: resumedInfo.reason } : {}) } }, startedAt);
      }
      return value;
    },
    markBudgetPaused(args) {
      fields(args, ['runId', 'projectSessionId'], ['runId']);
      assertUuid(args.runId);
      if (args.projectSessionId !== undefined) assertUuid(args.projectSessionId);
      const startedAt = emit.enabled ? performance.now() : 0;
      let marking;
      const value = tx((db) => {
        const run = runOf(db, args.runId);
        if (args.projectSessionId !== undefined && run.projectId !== args.projectSessionId) throw unavailable();
        const view = budgetStateOf(db, run);
        if (!view.exhausted) {
          return { value: { ...view, paused: view.paused, alreadyPaused: view.paused } };
        }
        marking = markBudgetPausedInTx(db, run, view);
        const after = budgetStateOf(db, run);
        return { value: { ...after, alreadyPaused: !marking }, changed: Boolean(marking) };
      });
      emitBudgetMarking(marking, startedAt);
      return value;
    },
    // --- Durable operator halt (RACK-DASHBOARD §7.12): an additive `halted`
    // field on the run record ({at, by, reason?}), absent = not halted (the
    // lazy-migration pattern of schedulerConfig/budgetPause: runs opened
    // before this slice read back unhalted with no write). Halting stops
    // mission ADVANCEMENT only: the supervisor pass/peek report state
    // 'halted' and delegate/publish/select nothing, while the journal,
    // receipts and hub sessions are untouched (hub sessions are the hub's
    // domain — this is not a process kill). Resume deletes the field and
    // appends the counterpart journal event in the same tx. Authorization
    // mirrors setBudget/setSchedulerConfig: coordinator+ with the holder
    // gate (legacy mode — no grants — passes for any project-authorized
    // caller, per the transitional rule in roleOf).
    haltState(args) {
      fields(args, ['runId'], ['runId']);
      assertUuid(args.runId);
      return tx((db) => ({ value: haltViewOf(runOf(db, args.runId)) }));
    },
    setHalted(args) {
      fields(args, ['runId', 'halted', 'participantId', 'reason'], ['runId', 'halted']);
      assertUuid(args.runId);
      if (typeof args.halted !== 'boolean') throw input();
      let reason;
      if (args.reason !== undefined) {
        if (typeof args.reason !== 'string' || !args.reason.trim() || args.reason.length > 256
            || /[\u0000-\u001f\u007f]/.test(args.reason)) throw input();
        reason = args.reason.trim();
      }
      const caller = callerOf(args.participantId);
      const startedAt = emit.enabled ? performance.now() : 0;
      let transition = null;
      const value = tx((db) => {
        const run = runOf(db, args.runId);
        assertRole(db, run, caller, 'coordinator');
        assertHolder(db, run, caller, Date.parse(now()));
        assertWriter(run);
        if (Boolean(run.halted) === args.halted) {
          return { value: { ...haltViewOf(run), changed: false } };
        }
        if (args.halted) {
          run.halted = { at: now(), by: effectiveOf(caller), ...(reason ? { reason } : {}) };
          append(db, run, { source: 'participant', to: 'coordinator',
            text: `run:halted:${reason ?? 'operator'}` });
        } else {
          const previousReason = run.halted?.reason;
          delete run.halted;
          append(db, run, { source: 'participant', to: 'coordinator',
            text: `run:resumed:${previousReason ?? 'operator'}` });
        }
        transition = { projectSessionId: run.projectId };
        return { value: { ...haltViewOf(run), changed: true }, changed: true };
      });
      if (emit.enabled && transition) {
        emit(args.halted ? 'run.halted' : 'run.resumed', { runId: args.runId,
          projectSessionId: transition.projectSessionId,
          outcome: args.halted ? 'halted' : 'resumed',
          attributes: { halted: args.halted } }, startedAt);
      }
      return value;
    },
    // Dispatch guard threaded into delegation delegate/send (the
    // assertVariantSendable pattern): only followups bound to a budgeted run
    // are checked. Within budget (or no budget) passes untouched — normal
    // delegations are never double-gated by the spend policy. Exhausted
    // runs pause durably (first marking) and refuse with E_BUDGET_EXHAUSTED
    // before any hub call; the delegation reservation stays retryable.
    assertBudgetSpendable(followupId) {
      if (typeof followupId !== 'string') return true;
      const startedAt = emit.enabled ? performance.now() : 0;
      let marking;
      let result;
      try {
        result = tx((db) => {
          const followup = recordOf(db.followups, followupId);
          if (!followup?.runId) return { value: { allowed: true } };
          const run = recordOf(db.runs, followup.runId);
          if (!run || !hasBudget(run.budget)) return { value: { allowed: true } };
          const view = budgetStateOf(db, run);
          if (!view.exhausted) return { value: { allowed: true } };
          marking = markBudgetPausedInTx(db, run, view);
          return { value: { allowed: false, reason: view.exhaustReason, runId: run.id,
            projectSessionId: run.projectId }, changed: Boolean(marking) };
        });
      } catch (err) {
        if (err?.code === 'E_NOT_FOUND' || err?.code === 'E_SCOPE') return true;
        throw err;
      }
      emitBudgetMarking(marking, startedAt);
      if (result.allowed) return true;
      const decision = evaluateSafetyPolicy({
        kind: 'spend', runId: result.runId, projectSessionId: result.projectSessionId,
      });
      const err = fail('E_BUDGET_EXHAUSTED',
        `Run budget exhausted (${result.reason}); raise the budget to resume.`);
      err.safetyReasons = [...decision.reasons];
      err.safetyDecision = decision;
      throw err;
    },
    // --- Exact-hash semantic cache (see budget.mjs note). Rows live in the
    // additive semanticCache table; a hit requires the original receipt to
    // still be terminal completed/exit 0 and, when an artifact ref was
    // recorded, the caller-verified artifactHash to match it. Failures are
    // never stored (store returns cached:false, no write).
    lookupSemanticCache(args) {
      fields(args, ['projectSessionId', 'task', 'access', 'role', 'artifactHash'],
        ['projectSessionId', 'task', 'access', 'role']);
      const { projectSessionId, task, access, role } = args;
      assertUuid(projectSessionId);
      if (!['plan', 'implement', 'review'].includes(role)
          || !['read-only', 'workspace-write'].includes(access)
          || (role === 'review' && access !== 'read-only')
          || typeof task !== 'string' || !task.trim() || task.length > 12000
          || (args.artifactHash !== undefined
            && (typeof args.artifactHash !== 'string' || !sha256Hex.test(args.artifactHash)))) throw input();
      authorize(projectSessionId);
      const key = semanticCacheKey({ projectSessionId, task, access, role });
      const startedAt = emit.enabled ? performance.now() : 0;
      let emitInfo;
      const value = tx((db) => {
        const row = recordOf(db.semanticCache, key);
        const miss = (reason) => {
          emitInfo = { hit: false, reason };
          return { value: { hit: false, key, reason } };
        };
        if (!row || row.projectSessionId !== projectSessionId) return miss('absent');
        if (row.expiresAt && Date.parse(now()) > Date.parse(row.expiresAt)) return miss('expired');
        const event = recordOf(db.events, row.eventId);
        const receipt = event?.receipt;
        if (!event || event.runId !== row.runId || event.view?.source !== 'runtime' || !receipt
            || receipt.status !== 'completed' || receipt.exitCode !== 0) return miss('receipt-not-successful');
        if (row.artifactRef && args.artifactHash !== row.artifactRef) return miss('artifact-mismatch');
        emitInfo = { hit: true, runId: row.runId };
        return { value: { hit: true, key, eventId: row.eventId, runId: row.runId,
          receiptEventId: row.eventId, artifactRef: row.artifactRef ?? null,
          expiresAt: row.expiresAt ?? null } };
      });
      if (emit.enabled && emitInfo) {
        emit(emitInfo.hit ? 'cache.hit' : 'cache.miss', {
          ...(emitInfo.runId ? { runId: emitInfo.runId } : {}), projectSessionId,
          ...(emitInfo.hit ? { eventId: value.eventId } : {}),
          outcome: emitInfo.hit ? 'hit' : 'miss',
          attributes: { cacheKey: key } }, startedAt);
      }
      return value;
    },
    storeSemanticCache(args) {
      fields(args, ['projectSessionId', 'task', 'access', 'role', 'eventId', 'artifactHash', 'ttlMs'],
        ['projectSessionId', 'task', 'access', 'role', 'eventId']);
      const { projectSessionId, task, access, role } = args;
      assertUuid(projectSessionId);
      assertUuid(args.eventId);
      if (!['plan', 'implement', 'review'].includes(role)
          || !['read-only', 'workspace-write'].includes(access)
          || (role === 'review' && access !== 'read-only')
          || typeof task !== 'string' || !task.trim() || task.length > 12000
          || (args.artifactHash !== undefined
            && (typeof args.artifactHash !== 'string' || !sha256Hex.test(args.artifactHash)))
          || (args.ttlMs !== undefined && (!integer(args.ttlMs) || args.ttlMs < 1))) throw input();
      const key = semanticCacheKey({ projectSessionId, task, access, role });
      return tx((db) => {
        const event = recordOf(db.events, args.eventId);
        if (!event) throw unavailable();
        const run = runOf(db, event.runId);
        if (run.projectId !== projectSessionId) throw unavailable();
        const receipt = event.receipt;
        if (event.view?.source !== 'runtime' || !receipt
            || receipt.status !== 'completed' || receipt.exitCode !== 0) {
          return { value: { cached: false, key, reason: 'receipt-not-successful' } };
        }
        const atMs = Date.parse(now());
        const row = {
          key, projectSessionId, runId: run.id, eventId: args.eventId,
          artifactRef: args.artifactHash ?? null,
          cachedAt: now(),
          expiresAt: args.ttlMs !== undefined ? new Date(atMs + args.ttlMs).toISOString() : null,
        };
        db.semanticCache[key] = row;
        return { value: { cached: true, key, eventId: args.eventId, runId: run.id,
          artifactRef: row.artifactRef, expiresAt: row.expiresAt }, changed: true };
      });
    },
    // Atomic scheduler-state patch inside the existing tx: merges the given
    // fields (fileSnapshots merge per path), and only writes/notifies when a
    // value actually changes — scheduler ticks evaluate state every pass,
    // so unchanged patches must stay free of store writes.
    updateSchedulerState(args) {
      fields(args, ['runId', 'lastAdvancedAt', 'readySince', 'fileSnapshots', 'lastCronFireMinute', 'lastMessageEventId'],
        ['runId']);
      assertUuid(args.runId);
      const timestamp = (value, field) => {
        if (value === null) return null;
        if (typeof value !== 'string' || value.length > 64 || !Number.isFinite(Date.parse(value))) {
          throw schedulerFieldError(field, 'must be an ISO timestamp or null');
        }
        return value;
      };
      const patch = {};
      if (Object.hasOwn(args, 'lastAdvancedAt')) patch.lastAdvancedAt = timestamp(args.lastAdvancedAt, 'lastAdvancedAt');
      if (Object.hasOwn(args, 'readySince')) patch.readySince = timestamp(args.readySince, 'readySince');
      if (Object.hasOwn(args, 'lastCronFireMinute')) {
        const value = args.lastCronFireMinute;
        if (value !== null && (!integer(value) || value < 0)) {
          throw schedulerFieldError('lastCronFireMinute', 'must be a non-negative integer minute timestamp or null');
        }
        patch.lastCronFireMinute = value;
      }
      if (Object.hasOwn(args, 'lastMessageEventId')) {
        const value = args.lastMessageEventId;
        if (value !== null && (typeof value !== 'string' || !uuid.test(value))) {
          throw schedulerFieldError('lastMessageEventId', 'must be an event id or null');
        }
        patch.lastMessageEventId = value;
      }
      if (Object.hasOwn(args, 'fileSnapshots')) {
        const snapshots = args.fileSnapshots;
        if (!snapshots || typeof snapshots !== 'object' || Array.isArray(snapshots)
            || Object.keys(snapshots).length > 64) {
          throw schedulerFieldError('fileSnapshots', 'must be an object of relative path -> mtimeMs|null');
        }
        for (const [entryPath, mtime] of Object.entries(snapshots)) {
          assertRelativeSchedulerPath(entryPath, 'fileSnapshots');
          if (mtime !== null && (!Number.isFinite(mtime) || mtime < 0)) {
            throw schedulerFieldError('fileSnapshots', 'mtime values must be non-negative numbers or null');
          }
        }
        patch.fileSnapshots = { ...snapshots };
      }
      return tx((db) => {
        const run = runOf(db, args.runId);
        const current = schedulerStateOf(run);
        const next = { ...current, fileSnapshots: { ...current.fileSnapshots } };
        for (const [key, value] of Object.entries(patch)) {
          if (key === 'fileSnapshots') Object.assign(next.fileSnapshots, value);
          else next[key] = value;
        }
        const changed = JSON.stringify(next) !== JSON.stringify(current);
        if (changed) run.schedulerState = next;
        return { value: { runId: run.id, state: next }, changed };
      });
    },
    // --- Multiplayer: presence / grants / takeover (see slice note above).
    // Presence rows are ephemeral-by-TTL (PRESENCE_TTL_MS=60s, expiry from the
    // injected now()) and live in this store's `presence` table; expiry is
    // lazy — reads/writes prune expired rows for the project and emit the
    // expiry transition exactly once (the row is gone afterwards). Meta is a
    // closed {clientName?, cursor?} display bag: cursor is an opaque bounded
    // token surfaced verbatim, clientName is redacted like other strings.
    // Shared mission state needs no new engine: it is this same journal.
    heartbeatPresence(args) {
      fields(args, ['participantId', 'projectSessionId', 'runId', 'role', 'meta'], ['projectSessionId']);
      const { projectSessionId } = args;
      assertUuid(projectSessionId);
      if (args.runId !== undefined) assertUuid(args.runId);
      if (args.role !== undefined && !RUN_ROLES.includes(args.role)) throw input();
      let meta;
      if (args.meta !== undefined) {
        const bag = args.meta;
        if (!bag || typeof bag !== 'object' || Array.isArray(bag)
            || Object.keys(bag).some((key) => !['clientName', 'cursor'].includes(key))) throw input();
        meta = {};
        if (bag.clientName !== undefined) {
          if (typeof bag.clientName !== 'string' || !bag.clientName.trim() || bag.clientName.length > 128
              || /[\u0000-\u001f\u007f]/.test(bag.clientName)) throw input();
          meta.clientName = redactSecrets(bag.clientName.trim());
        }
        if (bag.cursor !== undefined) {
          if (typeof bag.cursor !== 'string' || !token.test(bag.cursor)) throw input();
          meta.cursor = bag.cursor;
        }
      }
      const caller = callerOf(args.participantId);
      const effective = effectiveOf(caller);
      if (!effective) throw input();
      authorize(projectSessionId); // write: foreign project fails typed, like runs
      const startedAt = emit.enabled ? performance.now() : 0;
      const expired = [];
      let firstSeen = false;
      const value = tx((db) => {
        if (args.runId !== undefined) {
          const run = runOf(db, args.runId);
          if (run.projectId !== projectSessionId) throw unavailable();
        }
        const at = now();
        prunePresence(db, projectSessionId, Date.parse(at), expired);
        const key = hash(['presence', projectSessionId, effective, args.runId ?? null]);
        const old = recordOf(db.presence, key);
        firstSeen = !old; // absent, or pruned as expired above (emitted below)
        const row = {
          participantId: caller.claimed ?? old?.participantId ?? effective,
          effectiveParticipantId: effective, actor: caller.actor,
          selfAsserted: caller.selfAsserted,
          projectSessionId, runId: args.runId ?? null,
          role: args.role ?? old?.role ?? null, lastSeenAt: at,
          ...((meta ?? old?.meta) ? { meta: { ...(meta ?? old.meta) } } : {}),
        };
        db.presence[key] = row;
        return { value: { ...presenceView(row), firstSeen }, changed: true };
      });
      if (emit.enabled) {
        for (const row of expired) {
          emit('presence.heartbeat', { projectSessionId, ...(row.runId ? { runId: row.runId } : {}),
            outcome: 'expired',
            attributes: { participantId: row.participantId, effectiveParticipantId: row.effectiveParticipantId } }, startedAt);
        }
        if (firstSeen) {
          emit('presence.heartbeat', { projectSessionId, ...(args.runId ? { runId: args.runId } : {}),
            outcome: 'first-seen',
            attributes: { participantId: value.participantId, effectiveParticipantId: effective } }, startedAt);
        }
      }
      return value;
    },
    // Read: foreign/unknown project or run reports evidence-style
    // unavailable with no rows. Only rows inside the TTL are returned;
    // project-scoped rows (runId null) are visible beside run-scoped ones.
    listPresence(args = {}) {
      fields(args, ['projectSessionId', 'runId'], ['projectSessionId']);
      const { projectSessionId, runId } = args;
      assertUuid(projectSessionId);
      if (runId !== undefined) assertUuid(runId);
      const none = { state: 'unavailable', projectSessionId, runId: runId ?? null, participants: [] };
      if (!authorizeProjectOrNull(projectSessionId)) return none;
      if (runId !== undefined) {
        let run;
        try { run = tx((db) => ({ value: runOf(db, runId) })); }
        catch (err) {
          if (['E_NOT_FOUND', 'E_SCOPE'].includes(err?.code)) return none;
          throw err;
        }
        if (run.projectId !== projectSessionId) return none;
      }
      const startedAt = emit.enabled ? performance.now() : 0;
      const expired = [];
      const value = tx((db) => {
        prunePresence(db, projectSessionId, Date.parse(now()), expired);
        const participants = Object.values(db.presence)
          .filter((row) => row.projectSessionId === projectSessionId
            && (runId === undefined || row.runId === runId || row.runId === null))
          .sort((a, b) => String(a.effectiveParticipantId).localeCompare(String(b.effectiveParticipantId))
            || String(a.runId ?? '').localeCompare(String(b.runId ?? '')))
          .map(presenceView);
        return { value: { state: 'found', projectSessionId, runId: runId ?? null, participants },
          changed: expired.length > 0 };
      });
      if (emit.enabled) {
        for (const row of expired) {
          emit('presence.heartbeat', { projectSessionId, ...(row.runId ? { runId: row.runId } : {}),
            outcome: 'expired',
            attributes: { participantId: row.participantId, effectiveParticipantId: row.effectiveParticipantId } }, startedAt);
        }
      }
      return value;
    },
    // Per-run role grant. Bootstrap: with no grants for the run (legacy
    // mode) any project-authorized, identified grantor may grant, and the act
    // seeds the grantor as owner (a self-grant must therefore ask for owner).
    // Afterwards only owners grant/revoke. Re-granting the same role changes
    // nothing (created:false, no write). The granted participantId is the
    // EFFECTIVE id (session actor when bound), never a display claim.
    grantRun(args, operation) {
      fields(args, ['runId', 'participantId', 'role', 'byParticipantId'], ['runId', 'participantId', 'role']);
      const { runId, participantId, role } = args;
      assertUuid(runId);
      if (typeof participantId !== 'string' || !token.test(participantId)
          || !RUN_ROLES.includes(role)) throw input();
      const caller = callerOf(args.byParticipantId);
      const startedAt = emit.enabled ? performance.now() : 0;
      let granted;
      const value = tx((db) => {
        const run = runOf(db, runId);
        return once(db, runId, 'grant', operation, [participantId, role, caller.id ?? caller.claimed ?? null], () => {
          const grants = grantsOf(db, runId);
          let seededOwner = false;
          if (!grants.length) {
            if (!caller.id) throw fail('E_POLICY', 'Granting a role requires an identified caller participant.');
            if (participantId === caller.id && role !== 'owner') {
              throw fail('E_CONFLICT', 'The first grant seeds its grantor as owner; grant yourself owner first.');
            }
            seededOwner = true;
          } else {
            const mine = caller.id ? grants.find((row) => row.participantId === caller.id) : undefined;
            if (!mine || mine.role !== 'owner') {
              throw fail('E_FORBIDDEN', 'Only a run owner can grant roles.');
            }
          }
          let created = false;
          let changed = false;
          const put = (pid, grantRole) => {
            const key = hash(['grant', runId, pid]);
            const old = recordOf(db.grants, key);
            if (old?.role === grantRole) return;
            db.grants[key] = { id: key, projectSessionId: run.projectId, runId,
              participantId: pid, role: grantRole, grantedBy: caller.id, grantedAt: now() };
            changed = true;
            if (pid === participantId) created = true;
          };
          if (seededOwner && participantId !== caller.id) put(caller.id, 'owner');
          put(participantId, role);
          granted = { runId, projectSessionId: run.projectId, participantId, role,
            grantedBy: caller.id, created, seededOwner };
          return { value: { ...granted }, changed };
        });
      });
      if (emit.enabled && granted) {
        emit('run.granted', { runId, projectSessionId: value.projectSessionId, outcome: 'granted',
          attributes: { participantId, role, grantedBy: granted.grantedBy ?? undefined, created: granted.created } }, startedAt);
      }
      return value;
    },
    revokeGrant(args, operation) {
      fields(args, ['runId', 'participantId', 'byParticipantId'], ['runId', 'participantId']);
      const { runId, participantId } = args;
      assertUuid(runId);
      if (typeof participantId !== 'string' || !token.test(participantId)) throw input();
      const caller = callerOf(args.byParticipantId);
      const startedAt = emit.enabled ? performance.now() : 0;
      let revokedInfo;
      const value = tx((db) => {
        const run = runOf(db, runId);
        return once(db, runId, 'revoke', operation, [participantId, caller.id ?? caller.claimed ?? null], () => {
          const grants = grantsOf(db, runId);
          const key = hash(['grant', runId, participantId]);
          const target = recordOf(db.grants, key);
          // Legacy mode has nothing to revoke; enforced mode is owner-only.
          if (!grants.length || !target) {
            return { value: { runId, projectSessionId: run.projectId, participantId,
              role: target?.role ?? null, revoked: false } };
          }
          const mine = caller.id ? grants.find((row) => row.participantId === caller.id) : undefined;
          if (!mine || mine.role !== 'owner') throw fail('E_FORBIDDEN', 'Only a run owner can revoke roles.');
          if (target.role === 'owner' && grants.filter((row) => row.role === 'owner').length === 1) {
            throw fail('E_CONFLICT', 'The last owner of a run cannot be revoked.');
          }
          delete db.grants[key];
          revokedInfo = { role: target.role, projectSessionId: run.projectId };
          return { value: { runId, projectSessionId: run.projectId, participantId,
            role: target.role, revoked: true }, changed: true };
        });
      });
      if (emit.enabled && revokedInfo) {
        emit('run.revoked', { runId, projectSessionId: revokedInfo.projectSessionId, outcome: 'revoked',
          attributes: { participantId, role: revokedInfo.role, grantedBy: caller.id ?? undefined } }, startedAt);
      }
      return value;
    },
    listGrants(args) {
      fields(args, ['runId'], ['runId']);
      assertUuid(args.runId);
      return tx((db) => {
        const run = runOf(db, args.runId);
        return { value: {
          runId: run.id, projectSessionId: run.projectId,
          grants: grantsOf(db, run.id)
            .sort((a, b) => a.participantId.localeCompare(b.participantId))
            .map((row) => ({ participantId: row.participantId, role: row.role,
              grantedBy: row.grantedBy ?? null, grantedAt: row.grantedAt })),
          holder: { holderId: run.holderId ?? null, holderSince: run.holderSince ?? null,
            live: holderLive(db, run, Date.parse(now())) },
        } };
      });
    },
    // CAS takeover of the run's coordinator holder (owner-only in enforced
    // mode; legacy-authorized in legacy mode). Succeeds when there is no
    // holder, the holder has expired by TTL, expectedHolderId matches a live
    // holder, or the caller already is the holder (refresh). A live holder
    // with a missing/mismatched expectedHolderId denies with E_HELD and zero
    // writes (only a denied telemetry event). A transfer appends exactly one
    // participant takeover event (ids in text, to the coordinator) — the
    // inbox view fields stay within the existing event shape.
    takeoverRun(args, operation) {
      fields(args, ['runId', 'participantId', 'expectedHolderId'], ['runId']);
      const { runId } = args;
      assertUuid(runId);
      const expected = args.expectedHolderId ?? null;
      if (expected !== null && (typeof expected !== 'string'
          || (!token.test(expected) && !syncNodeHolderPattern.test(expected)))) throw input();
      const caller = callerOf(args.participantId);
      const effective = effectiveOf(caller);
      if (!effective) throw input();
      const startedAt = emit.enabled ? performance.now() : 0;
      let claimed;
      let value;
      try {
        value = tx((db) => {
          const run = runOf(db, runId);
          return once(db, runId, 'takeover', operation, [effective, expected], () => {
            assertRole(db, run, caller, 'owner');
            const at = now();
            const current = run.holderId ?? null;
            const live = current !== null && holderLive(db, run, Date.parse(at));
            const stored = storedHolderId(effective);
            const currentParts = holderParts(current);
            const alreadyHolder = current !== null && currentParts.participantId === effective
              && (currentParts.nodeId === null || localNodeId === null || currentParts.nodeId === localNodeId);
            const allowed = !current || !live || expected === current
              || (alreadyHolder && expected === null);
            if (!allowed) throw heldError(run);
            run.holderId = stored;
            run.holderSince = at;
            let eventId = null;
            if (!alreadyHolder) {
              eventId = append(db, run, { source: 'participant', to: 'coordinator',
                text: `takeover:${current ?? '-'}->${stored}` });
            }
            claimed = { previousHolderId: current, alreadyHolder, storedHolderId: stored, projectSessionId: run.projectId };
            return { value: { runId, projectSessionId: run.projectId, holderId: stored,
              previousHolderId: current, holderSince: at, eventId, alreadyHolder }, changed: true };
          });
        });
      } catch (err) {
        if (emit.enabled && err?.code === 'E_HELD') {
          emit('run.takeover_denied', { runId, outcome: 'denied', errorCode: 'E_HELD',
            attributes: { participantId: effective, holderId: err.holderId ?? undefined,
              previousHolderId: err.holderId ?? undefined } }, startedAt);
        }
        throw err;
      }
      if (emit.enabled && claimed && !claimed.alreadyHolder) {
        emit('run.takeover_claimed', { runId, projectSessionId: claimed.projectSessionId, outcome: 'claimed',
          attributes: { participantId: effective,
            previousHolderId: claimed.previousHolderId ?? undefined, holderId: claimed.storedHolderId } }, startedAt);
      }
      return value;
    },
    inbox(args) {
      fields(args, ['runId', 'after', 'limit'], ['runId']);
      const { runId, after, limit = 12 } = args;
      if (!integer(limit) || limit < 1) throw input();
      return tx((db) => {
        const run = runOf(db, runId);
        const from = position(after, run.id, run.events.length);
        const end = Math.min(run.events.length, from + Math.min(limit, 100));
        return { value: {
          items: run.events.slice(from, end).map((key) => db.events[key].view),
          nextCursor: Buffer.from(run.id + ':' + end).toString('base64url'),
          hasMore: end < run.events.length,
        } };
      });
    },
    // --- Time travel (§7.4 smallest honest slice): snapshot + fork over
    // the existing journal. run-snapshots.mjs owns the canonical projection
    // and replay derivation; these store methods own the read/copy under the
    // same tx+lock as every other run mutation. No new store, no new
    // persistence format, and the journal stays append-only: a fork copy is
    // a new run row with remapped event ids (global eventId uniqueness is
    // what keeps evidence/decision lookups unambiguous), never a rewrite of
    // the source. Editing means fork + a corrective participant event on
    // the fork through send/acceptDecision — there is intentionally no
    // replace/edit-history operation.
    // Snapshot is a read (no role gate, like inbox/evidence): full event
    // records up to the cursor, deep-copied so callers cannot mutate the
    // store through the result. stateHash is the run-id-independent
    // canonical projection hash from run-snapshots.mjs, so a fork taken at
    // this cursor hashes identically to this snapshot.
    runSnapshot(args) {
      fields(args, ['runId', 'eventId'], ['runId']);
      assertUuid(args.runId);
      if (args.eventId !== undefined) assertUuid(args.eventId);
      return tx((db) => {
        const run = runOf(db, args.runId);
        let end = run.events.length;
        if (args.eventId !== undefined) {
          const idx = run.events.indexOf(args.eventId);
          if (idx < 0) throw unavailable();
          end = idx + 1;
        }
        const keys = run.events.slice(0, end);
        const events = keys.map((key) => {
          const record = recordOf(db.events, key);
          if (!record) throw fail('E_STATE', 'The run store is invalid.');
          return JSON.parse(JSON.stringify(record));
        });
        return { value: {
          runId: run.id, projectSessionId: run.projectId,
          atEventId: keys.length ? keys[keys.length - 1] : null,
          includedEventIds: [...keys],
          stateHash: stateHashForEvents(events, run.projectId),
          capturedAt: now(), events,
          ...(run.forkedFrom ? { forkedFrom: { ...run.forkedFrom } } : {}),
        } };
      });
    },
    // Fork: new run whose journal is the source prefix up to atEventId with
    // event ids remapped per copy (replyTo remapped with them; receipts
    // copied with binding intact but a fresh receiptId and the new runId).
    // Provenance rides on the run record as forkedFrom {runId, eventId,
    // stateHash, at, eventCount}; the fork's snapshot at birth hashes
    // identically to the source snapshot at the cursor. Grants are carried
    // onto the fork (same roles, so an enforced source cannot be laundered
    // into a legacy fork); the holder claim is not. Mission follow-up rows
    // for the default `mission:<runId>:cp:<i>` keys are re-keyed to the
    // fork run id so a supervisor for the fork sees those checkpoints as
    // launched (their sessions still resolve under the source keys, and
    // delivery records are not copied — see run-snapshots.mjs residuals).
    // Variant rows, custom idempotency keys, attempts, operations, memory
    // index and scheduler state are NOT copied. Authorization: coordinator
    // on the source (legacy mode passes, per the transitional rule) with no
    // holder gate, because the source is not modified; the project is the
    // source project (a mismatched projectSessionId arg is unavailable).
    // Foreign/unknown source fails unavailable before any write.
    forkRun(args, operation) {
      fields(args, ['sourceRunId', 'atEventId', 'projectSessionId', 'participantId', 'priority', 'wake'],
        ['sourceRunId', 'atEventId']);
      assertUuid(args.sourceRunId);
      assertUuid(args.atEventId);
      if (args.projectSessionId !== undefined) assertUuid(args.projectSessionId);
      const config = (args.priority !== undefined || args.wake !== undefined)
        ? normalizeSchedulerConfig({ priority: args.priority, wake: args.wake }) : null;
      const caller = callerOf(args.participantId);
      const startedAt = emit.enabled ? performance.now() : 0;
      let createdInfo;
      const value = tx((db) => {
        const source = runOf(db, args.sourceRunId);
        if (args.projectSessionId !== undefined && args.projectSessionId !== source.projectId) throw unavailable();
        assertRole(db, source, caller, 'coordinator');
        const idx = source.events.indexOf(args.atEventId);
        if (idx < 0) throw unavailable();
        const prefixKeys = source.events.slice(0, idx + 1);
        const prefixRecords = prefixKeys.map((key) => {
          const record = recordOf(db.events, key);
          if (!record) throw fail('E_STATE', 'The run store is invalid.');
          return record;
        });
        const stateHash = stateHashForEvents(
          prefixRecords.map((r) => JSON.parse(JSON.stringify(r))), source.projectId);
        return once(db, args.sourceRunId, 'fork', operation,
          [args.atEventId, args.projectSessionId ?? null,
            caller.id ?? caller.claimed ?? null, config], () => {
            const newRunId = randomUUID();
            const idMap = new Map();
            const included = [];
            for (const key of prefixKeys) {
              const copy = JSON.parse(JSON.stringify(recordOf(db.events, key)));
              const newId = randomUUID();
              idMap.set(key, newId);
              if (copy.view) {
                copy.view.eventId = newId;
                if (copy.view.replyTo && idMap.has(copy.view.replyTo)) {
                  copy.view.replyTo = idMap.get(copy.view.replyTo);
                }
              }
              copy.runId = newRunId;
              if (copy.receipt) {
                if (Object.hasOwn(copy.receipt, 'runId')) copy.receipt.runId = newRunId;
                if (copy.receipt.receiptId) copy.receipt.receiptId = randomUUID();
              }
              db.events[newId] = copy;
              included.push(newId);
            }
            const forkedFrom = { runId: source.id, eventId: args.atEventId, stateHash,
              at: now(), eventCount: prefixKeys.length };
            const run = { id: newRunId, projectId: source.projectId,
              events: [...included], forkedFrom, createdAt: now() };
            seedWriter(run);
            if (config) run.schedulerConfig = { priority: config.priority, wake: config.wake };
            else if (source.schedulerConfig) {
              run.schedulerConfig = JSON.parse(JSON.stringify(source.schedulerConfig));
            }
            // Budget CONFIG carries to the fork (like grants); a pause record
            // does not — the fork re-derives spend from its copied journal.
            if (source.budget) run.budget = { ...source.budget };
            db.runs[newRunId] = run;
            for (const row of grantsOf(db, source.id)) {
              const key = hash(['grant', newRunId, row.participantId]);
              db.grants[key] = { ...row, id: key, runId: newRunId };
            }
            for (const row of Object.values(db.followups)) {
              if (row.runId !== source.id || typeof row.idempotencyKey !== 'string') continue;
              if (/:v\d+$/.test(row.idempotencyKey)) continue; // variants not copied
              const prefix = `mission:${source.id}:`;
              if (!row.idempotencyKey.startsWith(prefix)) continue; // custom keys not re-keyed
              const newKey = `mission:${newRunId}:${row.idempotencyKey.slice(prefix.length)}`;
              const newFollowupId = hash([source.projectId, { idempotencyKey: newKey }]);
              if (recordOf(db.followups, newFollowupId)) continue;
              db.followups[newFollowupId] = { id: newFollowupId, runId: newRunId,
                projectSessionId: source.projectId, repo: row.repo, pr: row.pr,
                idempotencyKey: newKey };
            }
            createdInfo = { eventCount: prefixKeys.length };
            return { value: { runId: newRunId, sourceRunId: source.id,
              atEventId: args.atEventId, projectSessionId: source.projectId,
              eventCount: prefixKeys.length, includedEventIds: included, stateHash,
              forkedFrom: { ...forkedFrom } }, changed: true };
          });
      });
      if (emit.enabled && createdInfo) {
        emit('run.forked', { runId: value.runId, projectSessionId: value.projectSessionId,
          ...(value.includedEventIds.length
            ? { eventId: value.includedEventIds[value.includedEventIds.length - 1] } : {}),
          outcome: 'forked',
          attributes: { sourceRunId: args.sourceRunId, atEventId: args.atEventId,
            eventCount: value.eventCount } }, startedAt);
      }
      return value;
    },
    writerState(args) {
      fields(args, ['runId'], ['runId']);
      assertUuid(args.runId);
      return tx((db) => {
        const run = runOf(db, args.runId);
        const writer = writerOf(run);
        return { value: {
          runId: run.id, projectSessionId: run.projectId,
          writerNodeId: writer.writerNodeId, writeEpoch: writer.writeEpoch,
          nodeId: localNodeId,
          isLocalWriter: localNodeId === null ? null
            : (!writer.writerNodeId || writer.writerNodeId === localNodeId),
        } };
      });
    },
    // Export-side read for run-sync.mjs: everything a sync packet needs
    // beyond the journal snapshot (writer/epoch, createdAt, run config,
    // grants, raw follow-up rows for this run, variant descriptors),
    // deep-copied in one tx. The live holder claim is deliberately NOT
    // carried: presence is local and TTL-bound, unlike journal state.
    syncPacketState(args) {
      fields(args, ['runId'], ['runId']);
      assertUuid(args.runId);
      return tx((db) => {
        const run = runOf(db, args.runId);
        const events = run.events.map((key) => {
          const record = recordOf(db.events, key);
          if (!record) throw fail('E_STATE', 'The run store is invalid.');
          return JSON.parse(JSON.stringify(record));
        });
        const variantsByCheckpoint = new Map();
        for (const row of Object.values(db.variants).filter((r) => r.runId === run.id)) {
          const list = variantsByCheckpoint.get(row.checkpointIndex) ?? [];
          list.push(row);
          variantsByCheckpoint.set(row.checkpointIndex, list);
        }
        const variants = [...variantsByCheckpoint.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([checkpointIndex, rows]) => {
            const sorted = [...rows].sort((a, b) => a.index - b.index);
            const first = sorted[0];
            const selection = variantSelectionOf(db, run.id, checkpointIndex);
            return {
              checkpointIndex, count: first.count, baseKey: first.baseKey,
              budget: { ...first.budget }, spawnedAt: first.spawnedAt ?? null,
              exhausted: sorted.filter((r) => r.exhaustedAt).map((r) => ({
                index: r.index, exhaustReason: r.exhaustReason, exhaustedAt: r.exhaustedAt ?? null,
                ...(r.exhaustedTurnCount != null ? { exhaustedTurnCount: r.exhaustedTurnCount } : {}),
                ...(r.exhaustedWallMs != null ? { exhaustedWallMs: r.exhaustedWallMs } : {}),
              })),
              selection: selection ? { winnerIndex: selection.winnerIndex, selectedAt: selection.selectedAt ?? null } : null,
            };
          });
        const writer = writerOf(run);
        return { value: {
          runId: run.id, projectSessionId: run.projectId,
          createdAt: run.createdAt ?? null,
          writerNodeId: writer.writerNodeId, writeEpoch: writer.writeEpoch,
          halted: run.halted ? JSON.parse(JSON.stringify(run.halted)) : null,
          budget: run.budget ? { ...run.budget } : null,
          schedulerConfig: run.schedulerConfig ? JSON.parse(JSON.stringify(run.schedulerConfig)) : null,
          forkedFrom: run.forkedFrom ? { ...run.forkedFrom } : null,
          atEventId: run.events.length ? run.events[run.events.length - 1] : null,
          includedEventIds: [...run.events],
          stateHash: stateHashForEvents(events, run.projectId),
          capturedAt: now(), events,
          followups: Object.values(db.followups)
            .filter((row) => row.runId === run.id)
            .sort((a, b) => String(a.id).localeCompare(String(b.id)))
            .map((row) => JSON.parse(JSON.stringify(row))),
          grants: grantsOf(db, run.id)
            .sort((a, b) => a.participantId.localeCompare(b.participantId))
            .map((row) => ({
              participantId: row.participantId, role: row.role,
              grantedBy: row.grantedBy ?? null, grantedAt: row.grantedAt ?? null,
            })),
          variants,
        } };
      });
    },
    // Import one sync packet in ONE tx (run-sync.mjs is the thin wrapper).
    // Merge rule, from the journal's nature: the packet journal must agree
    // with the local journal on the canonical projection (run-snapshots)
    // for their whole overlap — event ids are NOT the join key, because a
    // forked lineage remaps them while hashing identically. The first
    // canonical mismatch refuses E_CONFLICT with its divergence index and
    // zero writes; a packet that is a canonical prefix of the local journal
    // is an idempotent no-op. Suffix events adopt through their existing
    // one-time claims only: receipts register their observe() attempts key,
    // decisions land through the acceptDecision operations claim (identical
    // replay is impossible without the journal event, a different claim is
    // E_CONFLICT), follow-ups through the registerFollowup hash shape,
    // variants through the spawn/select claim shapes. Event ids and receipt
    // ids are PRESERVED (unlike forkRun): the run identity is the same run
    // on both machines, and the publish marker keys on the receipt event
    // id, so preserving it keeps corpus-wide exactly-once reconcile intact.
    // Fresh creation carries the packet's writer/epoch (importing does not
    // confer writer; failoverSync does) and its grants, so enforced mode
    // cannot be laundered into legacy by a node move. A higher packet epoch
    // is adopted only with a clean prefix — that is how a failover
    // propagates to the old writer's store, after which its coordinator
    // actions fail E_HELD held-by-node.
    importSyncPacket(args) {
      fields(args, ['packet', 'participantId', 'nodeId'], ['packet']);
      if (args.nodeId !== undefined && args.nodeId !== null
          && (typeof args.nodeId !== 'string' || !syncNodeIdPattern.test(args.nodeId))) throw input();
      const packet = validateSyncPacket(args.packet);
      const caller = callerOf(args.participantId);
      const packetEpoch = packet.sync.writeEpoch;
      const packetWriterNodeId = packet.sync.writerNodeId ?? null;
      return tx((db) => {
        authorize(packet.projectSessionId);
        let run = recordOf(db.runs, packet.runId);
        const fresh = !run;
        if (run && run.projectId !== packet.projectSessionId) throw unavailable();
        if (run) {
          assertRole(db, run, caller, 'coordinator');
        } else if (packet.grants.length) {
          const effective = effectiveOf(caller);
          const grant = effective ? packet.grants.find((g) => g.participantId === effective) : undefined;
          if ((runRoleRank[grant?.role] ?? -1) < runRoleRank.coordinator) {
            throw fail('E_FORBIDDEN', `Participant ${effective ?? 'unknown'} (${grant?.role ?? 'viewer'}) cannot perform this action; coordinator is required.`);
          }
        }
        const targetRecords = fresh ? [] : run.events.map((key) => {
          const record = recordOf(db.events, key);
          if (!record) throw fail('E_STATE', 'The run store is invalid.');
          return record;
        });
        const targetCanon = canonicalProjection(targetRecords);
        const packetCanon = canonicalProjection(packet.events);
        let common = 0;
        const limit = Math.min(targetCanon.length, packetCanon.length);
        while (common < limit && JSON.stringify(targetCanon[common]) === JSON.stringify(packetCanon[common])) common += 1;
        if (common < limit) {
          throw syncConflict('Sync packet diverges from the local journal.', { divergenceIndex: common });
        }
        const appending = packet.events.length > common;
        if (!fresh && appending) {
          const targetWriter = writerOf(run);
          if (packetEpoch < targetWriter.writeEpoch) {
            throw syncConflict('Sync packet write epoch is stale.', {
              divergenceIndex: common, actualEpoch: targetWriter.writeEpoch,
              actualWriterNodeId: targetWriter.writerNodeId,
            });
          }
          if (packetEpoch === targetWriter.writeEpoch && packetWriterNodeId && targetWriter.writerNodeId
              && packetWriterNodeId !== targetWriter.writerNodeId) {
            throw syncConflict('Sync packet was written by a different writer at the same epoch (split-brain).', {
              divergenceIndex: common, actualEpoch: targetWriter.writeEpoch,
              actualWriterNodeId: targetWriter.writerNodeId,
            });
          }
        }
        let changed = false;
        if (fresh) {
          run = {
            id: packet.runId, projectId: packet.projectSessionId, events: [],
            createdAt: packet.runMeta.createdAt ?? now(),
            writerNodeId: packetWriterNodeId, writeEpoch: packetEpoch,
          };
          if (packet.runMeta.schedulerConfig) {
            const config = normalizeSchedulerConfig(packet.runMeta.schedulerConfig);
            run.schedulerConfig = { priority: config.priority, wake: config.wake };
          }
          if (packet.runMeta.budget && hasBudget(packet.runMeta.budget)) run.budget = { ...packet.runMeta.budget };
          if (packet.runMeta.halted) run.halted = JSON.parse(JSON.stringify(packet.runMeta.halted));
          if (packet.forkedFrom) run.forkedFrom = { ...packet.forkedFrom };
          db.runs[run.id] = run;
          for (const grant of packet.grants) {
            const key = hash(['grant', run.id, grant.participantId]);
            db.grants[key] = { id: key, projectSessionId: run.projectId, runId: run.id,
              participantId: grant.participantId, role: grant.role,
              grantedBy: grant.grantedBy ?? null, grantedAt: grant.grantedAt ?? now() };
          }
          changed = true;
        }
        const idMap = new Map();
        for (let i = 0; i < common; i += 1) idMap.set(packet.events[i].view.eventId, targetRecords[i].view.eventId);
        const mapReply = (replyTo, index) => {
          if (replyTo === undefined || replyTo === null) return undefined;
          const mapped = idMap.get(replyTo);
          if (!mapped) throw syncConflict('Sync packet event replies to an event outside the packet prefix.', { divergenceIndex: index });
          return mapped;
        };
        let appendedCount = 0;
        for (let i = common; i < packet.events.length; i += 1) {
          const record = packet.events[i];
          const view = record.view;
          const targetId = view.eventId;
          if (recordOf(db.events, targetId)) {
            throw syncConflict('Sync packet event id already exists at a different journal position.', { divergenceIndex: i });
          }
          if (view.source === 'runtime') {
            const receipt = JSON.parse(JSON.stringify(record.receipt));
            const external = receipt.binding.adapter === 'opencode';
            const attemptKey = hash(external
              ? ['opencode', packet.projectSessionId, receipt.binding.sessionId, receipt.binding.messageId]
              : [packet.projectSessionId, receipt.binding.sessionId, receipt.binding.turn]);
            const attempt = recordOf(db.attempts, attemptKey);
            if (attempt && attempt.runId !== run.id) {
              throw syncConflict('Sync packet receipt turn already belongs to another run.', { divergenceIndex: i });
            }
            if (attempt?.eventId && attempt.eventId !== targetId) {
              throw syncConflict('Sync packet receipt turn was already claimed by another event.', { divergenceIndex: i });
            }
            if (typeof receipt.receiptId !== 'string' || !uuid.test(receipt.receiptId)) receipt.receiptId = randomUUID();
            if (attempt?.attemptId) receipt.attemptId = attempt.attemptId;
            else if (typeof receipt.attemptId !== 'string' || !uuid.test(receipt.attemptId)) receipt.attemptId = randomUUID();
            if (Object.hasOwn(receipt, 'runId')) receipt.runId = run.id;
            if (Object.hasOwn(receipt, 'projectId')) receipt.projectId = packet.projectSessionId;
            const newView = JSON.parse(JSON.stringify(view));
            const mappedReply = mapReply(newView.replyTo, i);
            if (mappedReply !== undefined) newView.replyTo = mappedReply; else delete newView.replyTo;
            db.events[targetId] = {
              runId: run.id, at: record.at,
              actor: record.actor ?? (receipt.binding.adapter === 'opencode' ? 'opencode' : 'rack'),
              view: newView, receipt,
            };
            db.attempts[attemptKey] = attempt
              ? { ...attempt, eventId: targetId }
              : { runId: run.id, attemptId: receipt.attemptId, eventId: targetId };
          } else if (view.decision) {
            const decision = view.decision;
            // Decisions adopt ONLY through the acceptDecision claim shape:
            // by construction that claim appends text = stored criterion,
            // so a packet whose text differs cannot be honored faithfully.
            if (view.text !== decision.criterion) {
              throw syncConflict('Sync decision event text does not match its criterion; refusing to adopt outside the acceptDecision claim.', { divergenceIndex: i });
            }
            if (view.to !== undefined && view.to !== 'coordinator') {
              throw syncConflict('Sync decision event is not addressed to the coordinator; refusing to adopt outside the acceptDecision claim.', { divergenceIndex: i });
            }
            const replyTarget = view.replyTo ? idMap.get(view.replyTo) : undefined;
            const targetReceipt = replyTarget ? recordOf(db.events, replyTarget) : undefined;
            if (!targetReceipt || targetReceipt.runId !== run.id || targetReceipt.view?.source !== 'runtime' || !targetReceipt.receipt) {
              throw syncConflict('Sync decision does not bind to a known runtime receipt.', { divergenceIndex: i });
            }
            const stored = {
              criterion: decision.criterion,
              ...(decision.rationale !== undefined ? { rationale: decision.rationale } : {}),
              ...(decision.reference !== undefined ? { reference: decision.reference } : {}),
              ...(decision.verification !== undefined ? { verification: decision.verification } : {}),
            };
            const key = hash(['decision-accept', run.id, replyTarget]);
            const fingerprint = hash([decision.commentId, decision.draftSha256, stored.criterion,
              stored.rationale ?? null, stored.reference ?? null, stored.verification ?? null]);
            if (recordOf(db.operations, key)) {
              throw syncConflict('Sync decision receipt already has an accepted decision claim.', { divergenceIndex: i });
            }
            db.events[targetId] = {
              runId: run.id, at: record.at,
              ...(record.actor !== undefined ? { actor: record.actor } : {}),
              view: { eventId: targetId, source: 'participant', to: 'coordinator', replyTo: replyTarget,
                text: stored.criterion,
                decision: { commentId: decision.commentId, draftSha256: decision.draftSha256, ...stored,
                  acceptedAt: decision.acceptedAt ?? now() } },
            };
            db.operations[key] = { fingerprint, value: { eventId: targetId, accepted: true, alreadyAccepted: false, queued: false } };
          } else {
            const newView = JSON.parse(JSON.stringify(view));
            const mappedReply = mapReply(newView.replyTo, i);
            if (mappedReply !== undefined) newView.replyTo = mappedReply; else delete newView.replyTo;
            db.events[targetId] = {
              runId: run.id, at: record.at,
              ...(record.actor !== undefined ? { actor: record.actor } : {}),
              view: newView,
            };
            if (newView.source === 'participant' && newView.to === 'dot') queueDotMessage(db, run, targetId);
          }
          run.events.push(targetId);
          idMap.set(targetId, targetId);
          appendedCount += 1;
        }
        // Follow-ups adopt through the registerFollowup claim shapes (the
        // hash input is the target shape, so ids are stable across nodes
        // when the run identity is preserved; repo/pr come from the LOCAL
        // completion target and a mismatch with the packet's refuses).
        let followupsAdopted = 0;
        let followupsSkipped = 0;
        const classes = packet.followups.map((followup) => syncFollowupClass(followup));
        if (classes.some((cls) => cls !== 'dot') && !completionTarget) {
          throw fail('E_POLICY', 'Sync import of follow-ups requires a configured follow-up target.');
        }
        for (let idx = 0; idx < packet.followups.length; idx += 1) {
          const followup = packet.followups[idx];
          const cls = classes[idx];
          if (cls === 'dot') {
            const mapped = idMap.get(followup.eventId);
            if (!mapped || completionTarget?.wakeOnMessages !== true || completionTarget.projectSessionId !== run.projectId) {
              followupsSkipped += 1;
              continue;
            }
            const id = hash(['dot-message', packet.projectSessionId, run.id, mapped]);
            if (!recordOf(db.followups, id)) {
              db.followups[id] = { id, runId: run.id, projectSessionId: packet.projectSessionId,
                repo: completionTarget.repo, pr: completionTarget.pr, eventId: mapped };
              followupsAdopted += 1;
              changed = true;
            }
            continue;
          }
          if ((followup.repo !== undefined && followup.repo !== completionTarget.repo)
              || (followup.pr !== undefined && followup.pr !== completionTarget.pr)) {
            throw syncConflict('Sync follow-up target does not match the local follow-up target.');
          }
          const targetShape = cls === 'send-turn'
            ? { kind: 'send-turn', sessionId: followup.sessionId, turn: followup.turn }
            : cls === 'opencode'
              ? { sessionId: followup.sessionId, messageId: followup.messageId }
              : { idempotencyKey: followup.idempotencyKey };
          const id = hash([packet.projectSessionId, targetShape]);
          const row = recordOf(db.followups, id);
          if (row && (row.runId !== run.id || row.repo !== completionTarget.repo || row.pr !== completionTarget.pr)) {
            throw syncConflict('Sync follow-up is already bound to another run or target.');
          }
          if (!row) {
            db.followups[id] = { id, runId: run.id, projectSessionId: packet.projectSessionId,
              repo: completionTarget.repo, pr: completionTarget.pr, ...targetShape };
            followupsAdopted += 1;
            changed = true;
          }
        }
        // Variants adopt through the spawnVariants/selectVariant claim
        // shapes, including budget-validated exhaustion markings.
        let variantsChanged = 0;
        for (const variant of packet.variants) {
          if (!completionTarget) throw fail('E_POLICY', 'Sync import of variants requires a configured follow-up target.');
          const budget = variantBudgetOf(variant.budget);
          const existing = variantRowsOf(db, run.id, variant.checkpointIndex);
          if (existing.length && (existing[0].count !== variant.count || existing[0].baseKey !== variant.baseKey
              || !sameVariantBudget(existing[0].budget, budget))) {
            throw syncConflict('Sync variant checkpoint already spawned with a different shape.');
          }
          for (let vi = 0; vi < variant.count; vi += 1) {
            const idempotencyKey = variantIdempotencyKey(variant.baseKey, vi);
            const followupId = hash([packet.projectSessionId, { idempotencyKey }]);
            const followup = recordOf(db.followups, followupId);
            if (followup && (followup.runId !== run.id || followup.repo !== completionTarget.repo || followup.pr !== completionTarget.pr)) {
              throw syncConflict('Sync variant follow-up is already bound to another run or target.');
            }
            if (!followup) {
              db.followups[followupId] = { id: followupId, runId: run.id, projectSessionId: packet.projectSessionId,
                repo: completionTarget.repo, pr: completionTarget.pr, idempotencyKey };
              followupsAdopted += 1;
              changed = true;
            }
            const variantRow = recordOf(db.variants, followupId);
            if (!variantRow) {
              db.variants[followupId] = { id: followupId, runId: run.id, checkpointIndex: variant.checkpointIndex, index: vi,
                count: variant.count, baseKey: variant.baseKey, idempotencyKey, projectSessionId: packet.projectSessionId,
                budget: { ...budget }, spawnedAt: variant.spawnedAt ?? now() };
              variantsChanged += 1;
              changed = true;
            } else if (variantRow.runId !== run.id || variantRow.checkpointIndex !== variant.checkpointIndex || variantRow.index !== vi) {
              throw syncConflict('Sync variant follow-up is already bound to another checkpoint or index.');
            }
          }
          for (const exhausted of variant.exhausted ?? []) {
            const variantRow = variantRowsOf(db, run.id, variant.checkpointIndex).find((r) => r.index === exhausted.index);
            if (!variantRow) throw syncConflict('Sync variant exhaustion refers to an unknown variant.');
            if (variantRow.exhaustedAt) {
              if (variantRow.exhaustReason !== exhausted.exhaustReason) {
                throw syncConflict('Sync variant exhaustion conflicts with the local marking.');
              }
              continue;
            }
            const variantBudget = variantRow.budget ?? {};
            const reason = variantBudget.maxTurns != null && exhausted.exhaustedTurnCount != null
                && exhausted.exhaustedTurnCount > variantBudget.maxTurns ? 'turns'
              : variantBudget.maxWallMs != null && exhausted.exhaustedWallMs != null
                && exhausted.exhaustedWallMs > variantBudget.maxWallMs ? 'wall-clock' : null;
            if (reason !== exhausted.exhaustReason) {
              throw syncConflict('Sync variant exhaustion does not validate against the local budget.');
            }
            variantRow.exhaustedAt = exhausted.exhaustedAt ?? now();
            variantRow.exhaustReason = reason;
            if (exhausted.exhaustedTurnCount != null) variantRow.exhaustedTurnCount = exhausted.exhaustedTurnCount;
            if (exhausted.exhaustedWallMs != null) variantRow.exhaustedWallMs = exhausted.exhaustedWallMs;
            variantsChanged += 1;
            changed = true;
          }
          if (variant.selection) {
            const winner = variantRowsOf(db, run.id, variant.checkpointIndex).find((r) => r.index === variant.selection.winnerIndex);
            if (!winner) throw syncConflict('Sync variant selection refers to an unknown variant.');
            if (winner.exhaustedAt) throw syncConflict('Sync variant selection names an exhausted variant.');
            const key = hash(['variant-select', run.id, variant.checkpointIndex]);
            const fingerprint = hash([variant.selection.winnerIndex, winner.id]);
            const old = recordOf(db.operations, key);
            if (!old) {
              db.operations[key] = { fingerprint, value: { winnerIndex: variant.selection.winnerIndex, followupId: winner.id,
                checkpointIndex: variant.checkpointIndex, selectedAt: variant.selection.selectedAt ?? now() } };
              variantsChanged += 1;
              changed = true;
            } else if (old.fingerprint !== fingerprint) {
              throw syncConflict('Sync variant selection conflicts with the local selection.');
            }
          }
        }
        let writerAdopted = false;
        if (!fresh && packetEpoch > writerOf(run).writeEpoch) {
          run.writerNodeId = packetWriterNodeId;
          run.writeEpoch = packetEpoch;
          writerAdopted = true;
          changed = true;
        }
        if (appendedCount > 0) changed = true;
        const writer = writerOf(run);
        return { value: {
          runId: run.id, projectSessionId: run.projectId, fresh,
          alreadyImported: !fresh && appendedCount === 0 && !writerAdopted && followupsAdopted === 0 && variantsChanged === 0,
          appendedCount, followupsAdopted, followupsSkipped, variantsChanged,
          eventCount: run.events.length,
          atEventId: run.events.length ? run.events[run.events.length - 1] : null,
          stateHash: stateHashForEvents(run.events.map((key) => recordOf(db.events, key)), run.projectId),
          writerNodeId: writer.writerNodeId, writeEpoch: writer.writeEpoch,
          divergenceIndex: null,
        }, changed };
      });
    },
    // Writer failover CAS: expectedEpoch (and optionally expected writer)
    // must match the durable (writerNodeId, writeEpoch) inside the same tx,
    // then the epoch increments and exactly one journal event records the
    // transfer. A stale epoch refuses E_CONFLICT with zero writes — that is
    // what makes a stale writer's store fail closed once the failover
    // packet reaches it (importSyncPacket adopts the higher epoch).
    failoverSync(args) {
      fields(args, ['runId', 'toNodeId', 'expectedEpoch', 'expectedWriterNodeId', 'participantId'],
        ['runId', 'toNodeId', 'expectedEpoch']);
      assertUuid(args.runId);
      if (typeof args.toNodeId !== 'string' || !syncNodeIdPattern.test(args.toNodeId)) throw input();
      if (!integer(args.expectedEpoch) || args.expectedEpoch < 0) throw input();
      if (args.expectedWriterNodeId !== undefined && args.expectedWriterNodeId !== null
          && (typeof args.expectedWriterNodeId !== 'string' || !syncNodeIdPattern.test(args.expectedWriterNodeId))) throw input();
      const caller = callerOf(args.participantId);
      return tx((db) => {
        const run = runOf(db, args.runId);
        assertRole(db, run, caller, 'coordinator');
        const current = writerOf(run);
        if (args.expectedWriterNodeId !== undefined && args.expectedWriterNodeId !== null
            && args.expectedWriterNodeId !== current.writerNodeId) {
          throw syncConflict('Sync failover expected writer does not match the current writer.', {
            actualEpoch: current.writeEpoch, actualWriterNodeId: current.writerNodeId,
          });
        }
        if (args.expectedEpoch !== current.writeEpoch) {
          throw syncConflict('Sync failover epoch is stale.', {
            actualEpoch: current.writeEpoch, actualWriterNodeId: current.writerNodeId,
          });
        }
        if (current.writerNodeId === args.toNodeId) {
          return { value: { runId: run.id, projectSessionId: run.projectId, writerNodeId: current.writerNodeId,
            previousWriterNodeId: current.writerNodeId, writeEpoch: current.writeEpoch, previousEpoch: current.writeEpoch,
            eventId: null, alreadyWriter: true } };
        }
        const previousEpoch = current.writeEpoch;
        run.writerNodeId = args.toNodeId;
        run.writeEpoch = previousEpoch + 1;
        const eventId = append(db, run, { source: 'participant', to: 'coordinator',
          text: `sync:failover:${current.writerNodeId ?? '-'}->${args.toNodeId}:epoch${run.writeEpoch}` });
        return { value: { runId: run.id, projectSessionId: run.projectId, writerNodeId: run.writerNodeId,
          previousWriterNodeId: current.writerNodeId, writeEpoch: run.writeEpoch, previousEpoch,
          eventId, alreadyWriter: false }, changed: true };
      });
    },
    send(args, operation) {
      fields(args, ['runId', 'text', 'to', 'replyTo', 'participantId'], ['runId', 'text']);
      const { runId, text, to, replyTo } = args;
      if (typeof text !== 'string' || !text.trim() || text.length > 12000
          || (to !== undefined && (typeof to !== 'string' || !token.test(to)))) throw input();
      if (replyTo !== undefined) assertUuid(replyTo);
      const startedAt = emit.enabled ? performance.now() : 0;
      let sentEventId;
      let sentProjectId;
      const value = tx((db) => {
        const run = runOf(db, runId);
        sentProjectId = run.projectId;
        assertRole(db, run, callerOf(args.participantId), 'editor');
        assertWriter(run);
        if (replyTo !== undefined && recordOf(db.events, replyTo)?.runId !== runId) throw unavailable();
        return once(db, runId, 'send', operation, [text, to ?? null, replyTo ?? null], () => {
          const eventId = append(db, run, { source: 'participant', text: redactSecrets(text),
            ...(to ? { to } : {}), ...(replyTo ? { replyTo } : {}) });
          sentEventId = eventId;
          if (to === 'dot') queueDotMessage(db, run, eventId);
          return { value: { eventId }, changed: true };
        });
      });
      if (emit.enabled) {
        emit('run.sent', { runId, projectSessionId: sentProjectId,
          eventId: sentEventId ?? value.eventId, outcome: sentEventId ? 'created' : 'replayed',
          attributes: { created: Boolean(sentEventId) } }, startedAt);
      }
      return value;
    },
    // One-time decision gate: a coordinator decision binds to one exact
    // runtime receipt. The intrinsic key hash([runId, eventId]) in the
    // operations table (the replyWorker pattern) makes acceptance one-time
    // with or without a client operation id: an identical replay returns the
    // stored acceptance, a different payload is E_CONFLICT. Acceptance is
    // coordinator-side, so nothing is queued for Dot (queued stays false).
    acceptDecision(args, operation) {
      fields(args, ['runId', 'eventId', 'commentId', 'draftSha256', 'criterion', 'rationale', 'reference', 'verification', 'participantId'],
        ['runId', 'eventId', 'commentId', 'draftSha256', 'criterion']);
      const { runId, eventId, commentId, draftSha256, criterion, rationale, reference, verification } = args;
      assertUuid(runId);
      assertUuid(eventId);
      if (!integer(commentId) || commentId < 1
          || typeof draftSha256 !== 'string' || !sha256Hex.test(draftSha256)
          || operation !== undefined && (typeof operation !== 'string' || !token.test(operation))) throw input();
      for (const value of [criterion, rationale, reference, verification]) {
        if (value !== undefined && (typeof value !== 'string' || !value.trim() || value.length > 12000)) throw input();
      }
      const stored = {
        criterion: redactSecrets(criterion),
        ...(rationale !== undefined ? { rationale: redactSecrets(rationale) } : {}),
        ...(reference !== undefined ? { reference: redactSecrets(reference) } : {}),
        ...(verification !== undefined ? { verification: redactSecrets(verification) } : {}),
      };
      const startedAt = emit.enabled ? performance.now() : 0;
      let acceptance;
      const value = tx((db) => {
        const run = runOf(db, runId);
        const target = recordOf(db.events, eventId);
        if (!target || target.runId !== runId || target.view?.source !== 'runtime' || !target.receipt) throw unavailable();
        // Acceptance is the coordinator action the holder claim protects.
        const caller = callerOf(args.participantId);
        assertRole(db, run, caller, 'coordinator');
        assertHolder(db, run, caller, Date.parse(now()));
        assertWriter(run);
        const key = hash(['decision-accept', runId, eventId]);
        const fingerprint = hash([commentId, draftSha256, stored.criterion,
          stored.rationale ?? null, stored.reference ?? null, stored.verification ?? null]);
        const old = recordOf(db.operations, key);
        if (old) {
          if (old.fingerprint !== fingerprint) {
            throw fail('E_CONFLICT', 'This receipt already has a different accepted decision.');
          }
          acceptance = { eventId: old.value.eventId, projectSessionId: run.projectId, created: false };
          return { value: { ...old.value, alreadyAccepted: true } };
        }
        const decision = { commentId, draftSha256, ...stored, acceptedAt: now() };
        const acceptanceEventId = append(db, run, { source: 'participant', to: 'coordinator',
          replyTo: eventId, text: stored.criterion, decision });
        const accepted = { eventId: acceptanceEventId, accepted: true, alreadyAccepted: false, queued: false };
        db.operations[key] = { fingerprint, value: accepted };
        acceptance = { eventId: acceptanceEventId, projectSessionId: run.projectId, created: true };
        return { value: accepted, changed: true };
      });
      if (emit.enabled && acceptance) {
        emit(acceptance.created ? 'run.decision_accepted' : 'run.decision_replayed',
          { runId, projectSessionId: acceptance.projectSessionId, eventId: acceptance.eventId,
            outcome: acceptance.created ? 'accepted' : 'replayed',
            attributes: { receiptEventId: eventId, commentId, created: acceptance.created } }, startedAt);
      }
      return value;
    },
    async replyWorker(args) {
      fields(args, ['eventId', 'text']);
      const { eventId } = args;
      assertUuid(eventId);
      if (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 12000) throw input();
      const text = redactSecrets(args.text);
      const startedAt = emit.enabled ? performance.now() : 0;
      let replyInfo;
      const finish = (value, outcome) => {
        if (emit.enabled && replyInfo) {
          emit('run.reply_dispatched', { runId: replyInfo.runId, projectSessionId: replyInfo.projectSessionId,
            sessionId: replyInfo.sessionId, turn: replyInfo.turn, eventId: value.eventId, outcome,
            attributes: { state: value.state } }, startedAt);
        }
        return value;
      };
      const claim = tx((db) => {
        const question = recordOf(db.events, eventId);
        if (question?.view.source !== 'participant' || question.view.to !== 'dot') throw unavailable();
        const run = runOf(db, question.runId);
        assertRole(db, run, callerOf(undefined), 'editor');
        assertWriter(run);
        const origin = recordOf(db.events, question.view.replyTo);
        const receipt = origin?.receipt;
        if (origin?.runId !== run.id || receipt?.binding?.adapter !== 'agent-rack'
            || receipt.rackStatus !== 'completed' || receipt.exitCode !== 0 || !resumeWorker) throw unavailable();
        const { sessionId, turn } = receipt.binding;
        // Exhausted variants receive no further turns (delegation.send has
        // the same guard for direct sends; this covers the reply path).
        const exhaustedVariant = Object.values(db.variants).find((row) => row.runId === run.id
          && row.exhaustedAt && findRackSession?.(run.projectId, row.idempotencyKey, row.id) === sessionId);
        if (exhaustedVariant) {
          throw fail('E_BUDGET_EXHAUSTED', 'This variant exhausted its budget and cannot receive further turns.');
        }
        if (emit.enabled) replyInfo = { runId: run.id, projectSessionId: run.projectId, sessionId, turn };
        const key = hash(['worker-reply', origin.view.eventId]);
        const fingerprint = hash([eventId, text]);
        const old = recordOf(db.operations, key);
        if (old) {
          if (old.fingerprint !== fingerprint) throw fail('E_CONFLICT', 'This turn already has a different reply.');
          return { value: { result: old.value } };
        }
        const answer = append(db, run, { source: 'participant', text, to: 'worker', replyTo: eventId });
        const result = { eventId: answer, state: 'dispatch_unknown' };
        db.operations[key] = { fingerprint, value: result };
        return { value: { key, projectId: run.projectId, runId: run.id, sessionId, turn, result }, changed: true };
      });
      if (!claim.key) return finish(claim.result, 'replayed');
      // Never resend an ambiguous request: the hub may already have accepted it.
      try {
        const result = await resumeWorker(claim.projectId, claim.sessionId, claim.turn, text, claim.runId);
        if (result?.accepted !== true || result.sessionId !== claim.sessionId) {
          return finish(claim.result, claim.result.state);
        }
      } catch (err) {
        // This specific error is raised before dispatch by the existing send path.
        if (err?.code !== 'E_STALE_TURN') return finish(claim.result, claim.result.state);
        return finish(tx((db) => {
          const value = { ...claim.result, state: 'stale' };
          db.operations[claim.key].value = value;
          return { value, changed: true };
        }), 'stale');
      }
      return finish(tx((db) => {
        const value = { ...claim.result, state: 'sent' };
        db.operations[claim.key].value = value;
        return { value, changed: true };
      }), 'sent');
    },
    // Write one run fact: memory-store append + index row, in that order,
    // inside the runs tx (see lock/crash-window note above). With an
    // operation id, an identical replay returns the same fact (once())
    // without a second memory append.
    writeMemory(args, operation) {
      fields(args, ['runId', 'eventId', 'text', 'type', 'tags', 'actor', 'scope'], ['runId', 'text']);
      const { runId, eventId } = args;
      assertUuid(runId);
      if (eventId !== undefined) assertUuid(eventId);
      const type = args.type ?? 'aprendizaje';
      if (!MEMORY_TYPES.includes(type)) throw input();
      if (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 8000) throw input();
      if (args.tags !== undefined && (!Array.isArray(args.tags) || args.tags.length > 32
          || args.tags.some((tag) => typeof tag !== 'string' || tag.length > 256))) throw input();
      const actorArg = args.actor !== undefined ? cleanActorScope(args.actor) : undefined;
      if (args.scope !== undefined
          && (typeof args.scope !== 'string' || !memoryScopePattern.test(args.scope.trim()))) throw input();
      const text = redactSecrets(args.text.trim());
      const projectSessionId = projectOfRun(runId);
      const workspace = resolveMemoryWorkspace(projectSessionId);
      const startedAt = emit.enabled ? performance.now() : 0;
      let createdInfo;
      const value = tx((db) => {
        const run = runOf(db, runId);
        if (run.projectId !== projectSessionId) throw unavailable();
        let sourceEvent;
        if (eventId !== undefined) {
          sourceEvent = recordOf(db.events, eventId);
          if (!sourceEvent || sourceEvent.runId !== runId) throw unavailable();
        }
        // Provenance actor is the fact author: explicit arg, else this
        // store's configured actor (the cited event's own actor stays
        // resolvable through that event).
        const actorValue = cleanActorScope(actorArg ?? actor ?? sourceEvent?.actor ?? 'tú');
        const scopeValue = args.scope !== undefined ? args.scope.trim() : actorValue;
        return once(db, runId, 'memory-write', operation,
          [text, type, eventId ?? null, actorValue, scopeValue, args.tags ?? []], () => {
            const at = now();
            const entry = addMemory(workspace, {
              type, text, tags: args.tags ?? [], author: actorValue,
              source: memorySource({ runId, projectSessionId: run.projectId,
                eventId: eventId ?? null, actor: actorValue, scope: scopeValue, at }),
            });
            if (recordOf(db.memory, entry.id)) {
              throw fail('E_STATE', 'Memory fact id collided with an indexed fact; the append landed unindexed.');
            }
            db.memory[entry.id] = { factId: entry.id, runId, projectSessionId: run.projectId,
              eventId: eventId ?? null, kind: 'fact', actor: actorValue, scope: scopeValue, createdAt: at };
            createdInfo = { projectSessionId: run.projectId, eventId: eventId ?? null };
            return { value: { factId: entry.id, runId, projectSessionId: run.projectId,
              eventId: eventId ?? null, kind: 'fact', createdAt: at }, changed: true };
          });
      });
      const result = { ...value, replayed: !createdInfo };
      if (emit.enabled) {
        emit('run.memory_written', { runId, projectSessionId,
          ...(result.eventId ? { eventId: result.eventId } : {}),
          outcome: createdInfo ? 'created' : 'replayed',
          attributes: { created: Boolean(createdInfo) } }, startedAt);
      }
      return result;
    },
    // Lexical search over indexed facts in the local memory store. Reads
    // never throw for a foreign/missing project or run: they return the
    // evidence-style {state:'unavailable'} shape (no leak). Rows whose fact
    // is missing, and run-memory facts with no index row, are reported in
    // `dangling` — never silently dropped, never a crash.
    searchMemory(args = {}) {
      fields(args, ['query', 'projectSessionId', 'runId', 'scope', 'limit', 'includeSuperseded'], ['query']);
      const { query, projectSessionId, runId, scope, limit = 10, includeSuperseded = false } = args;
      if (typeof query !== 'string' || !query.trim() || query.length > 512
          || !integer(limit) || limit < 1 || limit > 100
          || typeof includeSuperseded !== 'boolean'
          || (scope !== undefined && (typeof scope !== 'string' || !memoryScopePattern.test(scope.trim())))
          || (projectSessionId !== undefined && (typeof projectSessionId !== 'string' || !uuid.test(projectSessionId)))
          || (runId !== undefined && (typeof runId !== 'string' || !uuid.test(runId)))) throw input();
      const queryTokens = lexicalTokens(query);
      if (!queryTokens.length) throw input();

      let onlyProject = null;
      let onlyRun = null;
      if (runId !== undefined) {
        let run;
        try { run = tx((db) => ({ value: runOf(db, runId) })); }
        catch (err) {
          if (['E_NOT_FOUND', 'E_SCOPE'].includes(err?.code)) return unavailableSearch();
          throw err;
        }
        if (projectSessionId !== undefined && projectSessionId !== run.projectId) return unavailableSearch();
        onlyProject = run.projectId;
        onlyRun = runId;
      } else if (projectSessionId !== undefined) {
        if (!authorizeProjectOrNull(projectSessionId)) return unavailableSearch();
        onlyProject = projectSessionId;
      }
      if (!memoryWorkspaceFor) return unavailableSearch();

      const rowsAll = tx((db) => ({ value: Object.values(db.memory).map((row) => ({ ...row })) }));
      let rows;
      if (onlyRun) rows = rowsAll.filter((row) => row.runId === onlyRun);
      else if (onlyProject) rows = rowsAll.filter((row) => row.projectSessionId === onlyProject);
      else {
        const authCache = new Map();
        rows = rowsAll.filter((row) => {
          if (!authCache.has(row.projectSessionId)) {
            authCache.set(row.projectSessionId, authorizeProjectOrNull(row.projectSessionId));
          }
          return authCache.get(row.projectSessionId);
        });
      }
      const scopeValue = scope !== undefined ? scope.trim() : undefined;
      if (scopeValue) rows = rows.filter((row) => row.scope === scopeValue);

      const projectsToScan = new Set(rows.map((row) => row.projectSessionId));
      if (onlyProject) projectsToScan.add(onlyProject);
      const entriesByProject = new Map();
      for (const project of projectsToScan) {
        let workspace;
        try { workspace = resolveMemoryWorkspace(project); }
        catch (err) {
          if (err?.code === 'E_POLICY') { entriesByProject.set(project, new Map()); continue; }
          throw err;
        }
        entriesByProject.set(project, new Map(readMemory(workspace).map((e) => [e.id, e])));
      }

      const items = [];
      const dangling = [];
      for (const row of rows) {
        const entry = entriesByProject.get(row.projectSessionId)?.get(row.factId);
        if (!entry) {
          dangling.push({ factId: row.factId, kind: 'index-without-fact', runId: row.runId,
            projectSessionId: row.projectSessionId, eventId: row.eventId ?? null });
          continue;
        }
        const superseded = isSuperseded(row, entry);
        if (!includeSuperseded
            && !(entry.status === 'vigente' && !row.supersededBy && !entry.replacedBy)) continue;
        const factTokens = new Set(lexicalTokens(entry.text));
        const matched = queryTokens.filter((token) => factTokens.has(token)).length;
        if (!matched) continue;
        items.push({
          factId: row.factId, text: entry.text, type: entry.type, kind: row.kind,
          score: matched / queryTokens.length, createdAt: row.createdAt,
          superseded, supersededBy: supersededByOf(row, entry),
          provenance: { runId: row.runId, eventId: row.eventId ?? null,
            projectSessionId: row.projectSessionId, actor: row.actor, scope: row.scope, at: row.createdAt },
        });
      }
      // Orphan scan: run-memory facts in authorized workspaces with no index
      // row (the crash window between the two stores). Only facts whose
      // parsed provenance matches the authorized scope are reported.
      const indexedIds = new Set(rowsAll.map((row) => row.factId));
      for (const project of projectsToScan) {
        for (const entry of entriesByProject.get(project)?.values() ?? []) {
          if (indexedIds.has(entry.id)) continue;
          const parsed = parseMemorySource(entry.source);
          if (!parsed || parsed.projectSessionId !== project) continue;
          if (onlyRun && parsed.runId !== onlyRun) continue;
          if (onlyProject && parsed.projectSessionId !== onlyProject) continue;
          if (scopeValue && parsed.scope !== scopeValue) continue;
          dangling.push({ factId: entry.id, kind: 'fact-without-index', runId: parsed.runId,
            projectSessionId: parsed.projectSessionId, eventId: parsed.eventId });
        }
      }
      items.sort((a, b) => (b.score - a.score)
        || String(b.createdAt).localeCompare(String(a.createdAt))
        || a.factId.localeCompare(b.factId));
      dangling.sort((a, b) => a.factId.localeCompare(b.factId) || a.kind.localeCompare(b.kind));
      return { state: 'found', items: items.slice(0, limit), dangling };
    },
    // Fetch one indexed fact by id — including superseded facts, which stay
    // resolvable forever (nothing is ever hard-deleted). Foreign/missing
    // ids report evidence-style unavailable; an indexed id whose fact is
    // gone reports dangling.
    getMemory(args) {
      fields(args, ['factId', 'projectSessionId', 'runId'], ['factId']);
      const { factId, projectSessionId, runId } = args;
      if (typeof factId !== 'string' || !memoryFactId.test(factId)) throw input();
      if (projectSessionId !== undefined && (typeof projectSessionId !== 'string' || !uuid.test(projectSessionId))) throw input();
      if (runId !== undefined && (typeof runId !== 'string' || !uuid.test(runId))) throw input();
      const row = tx((db) => ({ value: recordOf(db.memory, factId) }));
      if (!row) return { state: 'unavailable', factId };
      if (projectSessionId !== undefined && projectSessionId !== row.projectSessionId) {
        return { state: 'unavailable', factId };
      }
      if (runId !== undefined && runId !== row.runId) return { state: 'unavailable', factId };
      if (!authorizeProjectOrNull(row.projectSessionId) || !memoryWorkspaceFor) {
        return { state: 'unavailable', factId };
      }
      let workspace;
      try { workspace = resolveMemoryWorkspace(row.projectSessionId); }
      catch (err) {
        if (err?.code === 'E_POLICY') return { state: 'unavailable', factId };
        throw err;
      }
      const entry = readMemory(workspace).find((item) => item.id === factId);
      if (!entry) return { state: 'dangling', factId, kind: 'index-without-fact' };
      return { state: 'found', fact: {
        factId, text: entry.text, type: entry.type, status: entry.status, tags: entry.tags,
        kind: row.kind, superseded: isSuperseded(row, entry),
        supersededBy: supersededByOf(row, entry),
        provenance: { runId: row.runId, eventId: row.eventId ?? null,
          projectSessionId: row.projectSessionId, actor: row.actor, scope: row.scope, at: row.createdAt },
      } };
    },
    // Supersession is the only forgetting: mark the old fact replaced in
    // both stores. The row and the fact stay resolvable by id. Replaying
    // the same supersession is a no-op; a different one is E_CONFLICT.
    supersedeMemory(args) {
      fields(args, ['factId', 'supersededBy', 'by'], ['factId', 'supersededBy']);
      const { factId, supersededBy } = args;
      if (typeof factId !== 'string' || !memoryFactId.test(factId)
          || typeof supersededBy !== 'string' || !memoryFactId.test(supersededBy)) throw input();
      const by = args.by !== undefined ? cleanActorScope(args.by) : undefined;
      const existing = tx((db) => ({ value: recordOf(db.memory, factId) }));
      if (!existing) throw unavailable();
      let workspace;
      try { workspace = resolveMemoryWorkspace(existing.projectSessionId); }
      catch (err) {
        if (err?.code !== 'E_POLICY') throw err;
        workspace = null; // policy is re-checked after authorization inside
      }
      const startedAt = emit.enabled ? performance.now() : 0;
      let marked;
      const value = tx((db) => {
        const row = recordOf(db.memory, factId);
        if (!row) throw unavailable();
        authorize(row.projectSessionId);
        const target = recordOf(db.memory, supersededBy);
        if (!target || target.projectSessionId !== row.projectSessionId) throw unavailable();
        if (row.supersededBy) {
          if (row.supersededBy === supersededBy) {
            return { value: { factId, supersededBy, superseded: true, alreadySuperseded: true } };
          }
          throw fail('E_CONFLICT', 'This fact already has a different superseding fact.');
        }
        if (!workspace) throw fail('E_POLICY', 'Run memory is not configured for this project.');
        setMemoryStatus(workspace, factId, 'reemplazada',
          { by: by ?? actor ?? 'tú', replacedBy: supersededBy });
        row.supersededBy = supersededBy;
        row.supersededAt = now();
        marked = { projectSessionId: row.projectSessionId, eventId: row.eventId ?? null };
        return { value: { factId, supersededBy, superseded: true, alreadySuperseded: false }, changed: true };
      });
      if (emit.enabled && marked) {
        emit('run.memory_superseded', { runId: existing.runId, projectSessionId: marked.projectSessionId,
          ...(marked.eventId ? { eventId: marked.eventId } : {}), outcome: 'superseded' }, startedAt);
      }
      return value;
    },
    // Deterministic summary of one run from its own events, stored as a
    // kind:'summary' fact. Idempotent per run state hash: summarizing an
    // unchanged run returns the same fact; a changed run writes a new
    // summary and supersedes the previous one(s).
    summarizeRun(runIdOrArgs) {
      const args = typeof runIdOrArgs === 'string' ? { runId: runIdOrArgs } : runIdOrArgs;
      fields(args, ['runId', 'projectSessionId'], ['runId']);
      const { runId } = args;
      assertUuid(runId);
      if (args.projectSessionId !== undefined) assertUuid(args.projectSessionId);
      const projectSessionId = projectOfRun(runId);
      if (args.projectSessionId !== undefined && args.projectSessionId !== projectSessionId) {
        throw unavailable();
      }
      const workspace = resolveMemoryWorkspace(projectSessionId);
      const startedAt = emit.enabled ? performance.now() : 0;
      let outcome;
      const value = tx((db) => {
        const run = runOf(db, runId);
        const records = run.events.map((id) => recordOf(db.events, id)).filter(Boolean);
        const stateHash = hash([runId, run.projectId, records.map((r) => [
          r.view.eventId, r.view.source, r.view.kind ?? null, r.view.text ?? null,
          r.view.to ?? null, r.view.replyTo ?? null, r.view.decision ?? null,
          r.receipt ? [r.receipt.status ?? null, r.receipt.exitCode ?? null] : null,
        ])]);
        const summaries = Object.values(db.memory)
          .filter((row) => row.runId === runId && row.kind === 'summary');
        const current = summaries.find((row) => row.stateHash === stateHash && !row.supersededBy);
        if (current) {
          const entry = readMemory(workspace).find((item) => item.id === current.factId);
          if (entry && entry.status !== 'reemplazada' && !entry.replacedBy) {
            outcome = { created: false, eventId: current.eventId ?? null };
            return { value: { factId: current.factId, runId, projectSessionId: run.projectId,
              kind: 'summary', eventId: current.eventId ?? null,
              sourceEventIds: [...(current.sourceEventIds ?? [])], stateHash,
              created: false, supersededFactId: null,
              textBytes: Buffer.byteLength(entry.text, 'utf8') } };
          }
        }
        const actorValue = cleanActorScope(actor ?? 'tú');
        const at = now();
        const lastEventId = run.events.length ? run.events[run.events.length - 1] : null;
        const text = deriveRunSummary(runId, run.projectId, records);
        const entry = addMemory(workspace, {
          type: 'aprendizaje', text, tags: [`run:${runId}`], author: actorValue,
          source: memorySource({ runId, projectSessionId: run.projectId,
            eventId: lastEventId, actor: actorValue, scope: actorValue, at }),
        });
        if (recordOf(db.memory, entry.id)) {
          throw fail('E_STATE', 'Memory fact id collided with an indexed fact; the append landed unindexed.');
        }
        db.memory[entry.id] = { factId: entry.id, runId, projectSessionId: run.projectId,
          eventId: lastEventId, sourceEventIds: [...run.events], kind: 'summary',
          actor: actorValue, scope: actorValue, createdAt: at, stateHash };
        let supersededFactId = null;
        const entriesNow = readMemory(workspace);
        for (const prev of summaries) {
          if (prev.supersededBy || prev.factId === entry.id) continue;
          if (entriesNow.some((item) => item.id === prev.factId)) {
            setMemoryStatus(workspace, prev.factId, 'reemplazada',
              { by: actorValue, replacedBy: entry.id });
          }
          prev.supersededBy = entry.id;
          prev.supersededAt = at;
          supersededFactId = prev.factId;
        }
        outcome = { created: true, eventId: lastEventId };
        return { value: { factId: entry.id, runId, projectSessionId: run.projectId,
          kind: 'summary', eventId: lastEventId, sourceEventIds: [...run.events],
          stateHash, created: true, supersededFactId,
          textBytes: Buffer.byteLength(text, 'utf8') }, changed: true };
      });
      if (emit.enabled && outcome) {
        emit('run.memory_summarized', { runId, projectSessionId,
          ...(outcome.eventId ? { eventId: outcome.eventId } : {}),
          outcome: outcome.created ? 'created' : 'reused',
          attributes: { created: outcome.created } }, startedAt);
      }
      return value;
    },
    // Derived run-memory state for the mission supervisor pass: indexed,
    // resolvable, non-superseded fact count plus the latest summary. Like
    // inbox it is run-scoped and throws unavailable for a foreign run.
    memoryState(runIdOrArgs) {
      const args = typeof runIdOrArgs === 'string' ? { runId: runIdOrArgs } : runIdOrArgs;
      fields(args, ['runId', 'projectSessionId'], ['runId']);
      const { runId } = args;
      assertUuid(runId);
      if (args.projectSessionId !== undefined) assertUuid(args.projectSessionId);
      const projectSessionId = projectOfRun(runId);
      if (args.projectSessionId !== undefined && args.projectSessionId !== projectSessionId) {
        throw unavailable();
      }
      const workspace = resolveMemoryWorkspace(projectSessionId);
      const rows = tx((db) => ({ value: Object.values(db.memory)
        .filter((row) => row.runId === runId).map((row) => ({ ...row })) }));
      const entries = new Map(readMemory(workspace).map((e) => [e.id, e]));
      let factsCount = 0;
      let danglingCount = 0;
      let latestSummary = null;
      for (const row of rows) {
        const entry = entries.get(row.factId);
        if (!entry) { danglingCount += 1; continue; }
        if (entry.status === 'vigente' && !row.supersededBy && !entry.replacedBy) {
          factsCount += 1;
          if (row.kind === 'summary'
              && (!latestSummary || String(row.createdAt) > String(latestSummary.createdAt))) {
            latestSummary = row;
          }
        }
      }
      return { state: 'found', runId, projectSessionId, factsCount,
        lastSummaryEventId: latestSummary?.eventId ?? null,
        summaryFactId: latestSummary?.factId ?? null, danglingCount };
    },
    // --- Self-improving (§7.5): propose/evaluate/apply/rollback/reevaluate.
    // See the slice note by assertCanEvaluate for states, roles and the
    // eval-composition rule. Proposals are editor+; evaluation is
    // coordinator+ or system; apply/rollback are coordinator+ with the
    // holder gate (mirror acceptDecision). MCP exposes propose/list/apply/
    // rollback only: evaluate needs an in-process runner, which the bridge
    // does not configure with a candidate-aware scorer this slice.
    proposeSelfEdit(args, operation) {
      fields(args, ['runId', 'projectSessionId', 'kind', 'target', 'value', 'rationale', 'participantId', 'supersedes'],
        ['runId', 'kind', 'target', 'value', 'rationale']);
      const { runId, kind, target } = args;
      assertUuid(runId);
      if (args.projectSessionId !== undefined) assertUuid(args.projectSessionId);
      const def = parseSelfEditTarget(kind, target); // E_POLICY/E_INPUT before any write
      const value = validateSelfEditValue(def, args.value);
      if (Buffer.byteLength(JSON.stringify(value), 'utf8') > SELF_EDIT_VALUE_MAX_BYTES) throw input();
      const rationale = validateSelfEditRationale(args.rationale);
      if (args.supersedes !== undefined && (typeof args.supersedes !== 'string' || !uuid.test(args.supersedes))) throw input();
      const caller = callerOf(args.participantId);
      const effective = effectiveOf(caller);
      if (!effective) throw input();
      const startedAt = emit.enabled ? performance.now() : 0;
      let createdInfo;
      const valueOut = tx((db) => {
        const run = runOf(db, runId);
        if (args.projectSessionId !== undefined && args.projectSessionId !== run.projectId) throw unavailable();
        assertRole(db, run, caller, 'editor');
        return once(db, runId, 'self-edit-propose', operation,
          [kind, target, value, rationale, args.supersedes ?? null, effective], () => {
            if (args.supersedes !== undefined) {
              const prior = recordOf(db.selfEdits, args.supersedes);
              if (!prior || prior.projectSessionId !== run.projectId) throw unavailable();
              if (prior.target !== target) throw input();
            }
            const workspace = resolveSelfEditWorkspace(run.projectId, def);
            const base = effectiveAt(db, def, run.projectId, workspace);
            const at = now();
            const id = randomUUID();
            db.selfEdits[id] = {
              id, projectSessionId: run.projectId, runId, kind, target,
              patch: { key: target, value: cloneSelfEditValue(value) },
              rationale,
              author: { id: effective, actor: caller.actor, claimed: caller.claimed, selfAsserted: caller.selfAsserted },
              baseHash: hash(base.value), baseValue: cloneSelfEditValue(base.value), baseAbsent: base.absent,
              createdAt: at, state: 'proposed',
              supersedes: args.supersedes ?? null,
              evalResult: null, evalClaimId: null,
              appliedAt: null, appliedBy: null, previousValue: null, previousAbsent: false,
              previousHash: null, previousProposalId: null,
              rolledBackAt: null, rolledBackBy: null, rollbackReason: null, rollbackOf: null,
            };
            createdInfo = { projectSessionId: run.projectId };
            return { value: { proposalId: id, runId, projectSessionId: run.projectId, kind, target,
              state: 'proposed', createdAt: at, baseHash: db.selfEdits[id].baseHash,
              authorId: effective, supersedes: args.supersedes ?? null }, changed: true };
          });
      });
      if (emit.enabled && createdInfo) {
        emit('selfedit.proposed', { runId, projectSessionId: createdInfo.projectSessionId,
          outcome: 'proposed',
          attributes: { proposalId: valueOut.proposalId, kind, target } }, startedAt);
      }
      return valueOut;
    },
    listSelfEdits(args = {}) {
      fields(args, ['runId', 'projectSessionId', 'state'], []);
      if (args.runId === undefined && args.projectSessionId === undefined) throw input();
      if (args.runId !== undefined) assertUuid(args.runId);
      if (args.projectSessionId !== undefined) assertUuid(args.projectSessionId);
      if (args.state !== undefined && !['proposed', 'evaluating', 'accepted', 'rejected', 'rolled-back'].includes(args.state)) throw input();
      let resolvedProject = args.projectSessionId ?? null;
      return tx((db) => {
        if (args.runId !== undefined) {
          const run = runOf(db, args.runId);
          if (resolvedProject !== null && resolvedProject !== run.projectId) throw unavailable();
          resolvedProject = run.projectId;
        } else {
          authorize(resolvedProject);
        }
        const proposals = Object.values(db.selfEdits)
          .filter((row) => row.projectSessionId === resolvedProject
            && (args.runId === undefined || row.runId === args.runId)
            && (args.state === undefined || row.state === args.state))
          .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.id.localeCompare(b.id))
          .map((row) => JSON.parse(JSON.stringify(row)));
        return { value: { projectSessionId: resolvedProject, runId: args.runId ?? null, proposals } };
      });
    },
    effectiveSelfEditValue(projectSessionId, target) {
      assertUuid(projectSessionId);
      authorize(projectSessionId);
      const def = selfEditDefForTarget(target);
      const workspace = resolveSelfEditWorkspace(projectSessionId, def);
      return tx((db) => ({ value: cloneSelfEditValue(effectiveAt(db, def, projectSessionId, workspace).value) }));
    },
    effectiveSelfEditConfig(projectSessionId) {
      assertUuid(projectSessionId);
      authorize(projectSessionId);
      return tx((db) => ({ value: Object.fromEntries(
        Object.entries(db.selfEditConfig[projectSessionId] ?? {})
          .map(([key, entry]) => [key, cloneSelfEditValue(entry.value)])) }));
    },
    async evaluateSelfEdit(argsOrId, maybeOptions) {
      const args = typeof argsOrId === 'string'
        ? { proposalId: argsOrId, ...(maybeOptions ?? {}) } : (argsOrId ?? {});
      fields(args, ['proposalId', 'participantId', 'system', 'runEvals', 'suite', 'minScore'], ['proposalId']);
      const { proposalId } = args;
      assertUuid(proposalId);
      if (args.system !== undefined && typeof args.system !== 'boolean') throw input();
      if (args.runEvals !== undefined && typeof args.runEvals !== 'function') throw input();
      if (args.suite !== undefined && (typeof args.suite !== 'string' || !args.suite.trim() || args.suite.length > 64)) throw input();
      const minScore = args.minScore ?? SELF_EDIT_DEFAULT_MIN_SCORE;
      if (typeof minScore !== 'number' || !Number.isFinite(minScore) || minScore < 0 || minScore > 1) throw input();
      const viewOf = (row, extra = {}) => ({
        proposalId: row.id, runId: row.runId, projectSessionId: row.projectSessionId,
        kind: row.kind, target: row.target, state: row.state,
        evalResult: row.evalResult ? { ...row.evalResult } : null,
        alreadyEvaluated: false, alreadyEvaluating: false, ...extra,
      });
      const inflight = inflightEvals.get(proposalId);
      if (inflight) {
        // Shared with the in-flight caller only after this caller's own
        // role check (a claim without running the runner again).
        tx((db) => {
          const row = recordOf(db.selfEdits, proposalId);
          if (!row) throw unavailable();
          assertCanEvaluate(db, runOf(db, row.runId), args);
          return { value: true };
        });
        return inflight;
      }
      const promise = (async () => {
        const token = randomUUID();
        const claim = tx((db) => {
          const row = recordOf(db.selfEdits, proposalId);
          if (!row) throw unavailable();
          const run = runOf(db, row.runId);
          const evaluator = assertCanEvaluate(db, run, args);
          if (row.state === 'accepted' || row.state === 'rejected') {
            return { value: { kind: 'done', view: viewOf(row, { alreadyEvaluated: true }) } };
          }
          if (row.state === 'rolled-back') {
            throw fail('E_CONFLICT', 'A rolled-back proposal cannot be evaluated.');
          }
          if (row.state === 'evaluating') {
            return { value: { kind: 'evaluating', view: viewOf(row, { alreadyEvaluating: true }) } };
          }
          row.state = 'evaluating';
          row.evaluatingAt = now();
          row.evalClaimId = token;
          row.evaluator = evaluator;
          return { value: { kind: 'claimed', candidate: candidateFor(db, row),
            meta: { runId: row.runId, projectSessionId: row.projectSessionId, kind: row.kind, target: row.target } },
          changed: true };
        });
        if (claim.kind === 'done') return claim.view;
        if (claim.kind === 'evaluating') {
          // Another instance/process claimed it: bounded poll for its result
          // instead of running the evals a second time.
          const deadline = Date.now() + 10_000;
          for (;;) {
            const current = tx((db) => {
              const row = recordOf(db.selfEdits, proposalId);
              if (!row) throw unavailable();
              return { value: viewOf(row, {
                alreadyEvaluated: row.state === 'accepted' || row.state === 'rejected',
                alreadyEvaluating: row.state === 'evaluating',
              }) };
            });
            if (current.state !== 'evaluating') return current;
            if (Date.now() >= deadline) return current;
            await sleepMs(10);
          }
        }
        const startedAt = emit.enabled ? performance.now() : 0;
        const outcome = await runEvalOutcome({ candidate: claim.candidate, runEvals: args.runEvals,
          suite: args.suite, minScore });
        let finalized;
        const valueOut = tx((db) => {
          const row = recordOf(db.selfEdits, proposalId);
          if (!row) throw unavailable();
          if (row.evalClaimId !== token || row.state !== 'evaluating') {
            return { value: viewOf(row, { alreadyEvaluated: row.state === 'accepted' || row.state === 'rejected' }) };
          }
          row.evalResult = { ...outcome, at: now() };
          row.state = outcome.gate === 'pass' ? 'accepted' : 'rejected';
          row.evaluatedAt = row.evalResult.at;
          row.evalClaimId = null;
          finalized = { score: outcome.score, gate: outcome.gate, projectSessionId: row.projectSessionId,
            kind: row.kind, target: row.target, runId: row.runId };
          return { value: viewOf(row), changed: true };
        });
        if (emit.enabled && finalized) {
          emit('selfedit.evaluated', { runId: finalized.runId, projectSessionId: finalized.projectSessionId,
            outcome: 'evaluated',
            attributes: { proposalId, kind: finalized.kind, score: finalized.score } }, startedAt);
          emit(finalized.gate === 'pass' ? 'selfedit.accepted' : 'selfedit.rejected',
            { runId: finalized.runId, projectSessionId: finalized.projectSessionId,
              outcome: finalized.gate === 'pass' ? 'accepted' : 'rejected',
              attributes: { proposalId, kind: finalized.kind, score: finalized.score } }, startedAt);
        }
        return valueOut;
      })();
      inflightEvals.set(proposalId, promise);
      try { return await promise; } finally { inflightEvals.delete(proposalId); }
    },
    applySelfEdit(args) {
      fields(args, ['proposalId', 'participantId'], ['proposalId']);
      const { proposalId } = args;
      assertUuid(proposalId);
      const caller = callerOf(args.participantId);
      const meta = tx((db) => {
        const row = recordOf(db.selfEdits, proposalId);
        if (!row) throw unavailable();
        return { value: { projectSessionId: row.projectSessionId, runId: row.runId, kind: row.kind, target: row.target } };
      });
      const def = parseSelfEditTarget(meta.kind, meta.target);
      const workspace = resolveSelfEditWorkspace(meta.projectSessionId, def);
      const startedAt = emit.enabled ? performance.now() : 0;
      let appliedInfo;
      const valueOut = tx((db) => {
        const row = recordOf(db.selfEdits, proposalId);
        if (!row) throw unavailable();
        const run = runOf(db, row.runId);
        assertRole(db, run, caller, 'coordinator');
        assertHolder(db, run, caller, Date.parse(now()));
        if (row.appliedAt) {
          return { value: { proposalId: row.id, runId: row.runId, projectSessionId: row.projectSessionId,
            kind: row.kind, target: row.target, state: row.state, applied: true, alreadyApplied: true,
            appliedAt: row.appliedAt, previousHash: row.previousHash } };
        }
        if (row.state !== 'accepted') {
          throw fail('E_CONFLICT', 'Only an accepted proposal can be applied.');
        }
        const current = effectiveAt(db, def, row.projectSessionId, workspace);
        if (hash(current.value) !== row.baseHash) {
          throw fail('E_CONFLICT', 'The live value drifted since the proposal was made; refusing to blind-apply.');
        }
        const at = now();
        const previousProposalId = previousAppliedProposalId(db, row);
        writeSurfaceValue(db, def, row.projectSessionId, workspace, row.patch.value, false, row.id, at);
        row.previousValue = cloneSelfEditValue(current.value);
        row.previousAbsent = current.absent;
        row.previousHash = hash(current.value);
        row.previousProposalId = previousProposalId;
        row.appliedAt = at;
        row.appliedBy = effectiveOf(caller);
        row.appliedFromHash = hash(row.patch.value);
        row.applyEventId = append(db, run, { source: 'participant', to: 'coordinator',
          text: `self-edit:applied:${row.id}:${row.target}` });
        appliedInfo = { projectSessionId: row.projectSessionId, runId: row.runId, kind: row.kind, target: row.target };
        return { value: { proposalId: row.id, runId: row.runId, projectSessionId: row.projectSessionId,
          kind: row.kind, target: row.target, state: row.state, applied: true, alreadyApplied: false,
          appliedAt: at, previousHash: row.previousHash }, changed: true };
      });
      if (emit.enabled && appliedInfo) {
        emit('selfedit.applied', { runId: appliedInfo.runId, projectSessionId: appliedInfo.projectSessionId,
          outcome: 'applied',
          attributes: { proposalId, kind: appliedInfo.kind, target: appliedInfo.target } }, startedAt);
      }
      return valueOut;
    },
    rollbackSelfEdit(args) {
      fields(args, ['proposalId', 'participantId', 'reason'], ['proposalId']);
      const { proposalId } = args;
      assertUuid(proposalId);
      if (args.reason !== undefined && (typeof args.reason !== 'string' || args.reason.length > 256)) throw input();
      const caller = callerOf(args.participantId);
      const meta = tx((db) => {
        const row = recordOf(db.selfEdits, proposalId);
        if (!row) throw unavailable();
        return { value: { projectSessionId: row.projectSessionId, runId: row.runId, kind: row.kind, target: row.target } };
      });
      const def = parseSelfEditTarget(meta.kind, meta.target);
      const workspace = resolveSelfEditWorkspace(meta.projectSessionId, def);
      const startedAt = emit.enabled ? performance.now() : 0;
      let rolledInfo;
      const valueOut = tx((db) => {
        const row = recordOf(db.selfEdits, proposalId);
        if (!row) throw unavailable();
        const run = runOf(db, row.runId);
        assertRole(db, run, caller, 'coordinator');
        assertHolder(db, run, caller, Date.parse(now()));
        if (row.state === 'rolled-back' && row.rolledBackAt) {
          return { value: { proposalId: row.id, runId: row.runId, projectSessionId: row.projectSessionId,
            kind: row.kind, target: row.target, state: 'rolled-back', rolledBack: true,
            alreadyRolledBack: true, rolledBackAt: row.rolledBackAt } };
        }
        if (!row.appliedAt) throw fail('E_CONFLICT', 'Only an applied proposal can be rolled back.');
        const current = effectiveAt(db, def, row.projectSessionId, workspace);
        if (row.appliedFromHash && hash(current.value) !== row.appliedFromHash) {
          throw fail('E_CONFLICT', 'The live value drifted since this proposal was applied; refusing to clobber it.');
        }
        const at = now();
        restorePreviousInTx(db, row, workspace, {
          by: effectiveOf(caller), reason: args.reason ? redactSecrets(args.reason.trim()) : 'manual', at,
        });
        rolledInfo = { projectSessionId: row.projectSessionId };
        return { value: { proposalId: row.id, runId: row.runId, projectSessionId: row.projectSessionId,
          kind: row.kind, target: row.target, state: row.state, rolledBack: true,
          alreadyRolledBack: false, rolledBackAt: at }, changed: true };
      });
      if (emit.enabled && rolledInfo) {
        emit('selfedit.rolled_back', { runId: meta.runId, projectSessionId: rolledInfo.projectSessionId,
          outcome: 'rolled-back',
          attributes: { proposalId, kind: meta.kind, target: meta.target } }, startedAt);
      }
      return valueOut;
    },
    async reevaluateSelfEdit(argsOrId, maybeOptions) {
      const args = typeof argsOrId === 'string'
        ? { proposalId: argsOrId, ...(maybeOptions ?? {}) } : (argsOrId ?? {});
      fields(args, ['proposalId', 'participantId', 'system', 'runEvals', 'suite', 'epsilon'], ['proposalId']);
      const { proposalId } = args;
      assertUuid(proposalId);
      if (args.system !== undefined && typeof args.system !== 'boolean') throw input();
      if (args.runEvals !== undefined && typeof args.runEvals !== 'function') throw input();
      if (args.suite !== undefined && (typeof args.suite !== 'string' || !args.suite.trim() || args.suite.length > 64)) throw input();
      const epsilon = args.epsilon ?? SELF_EDIT_DEFAULT_EPSILON;
      if (typeof epsilon !== 'number' || !Number.isFinite(epsilon) || epsilon < 0 || epsilon > 1) throw input();
      const inflight = inflightReevals.get(proposalId);
      if (inflight) return inflight;
      const promise = (async () => {
        const token = randomUUID();
        const meta = tx((db) => ({ value: recordOf(db.selfEdits, proposalId) ?? null }));
        if (!meta) throw unavailable();
        const def = parseSelfEditTarget(meta.kind, meta.target);
        const workspace = resolveSelfEditWorkspace(meta.projectSessionId, def);
        const claim = tx((db) => {
          const row = recordOf(db.selfEdits, proposalId);
          if (!row) throw unavailable();
          const run = runOf(db, row.runId);
          const evaluator = assertCanEvaluate(db, run, args);
          if (row.state === 'rolled-back') {
            return { value: { kind: 'rolled-back', view: {
              proposalId: row.id, runId: row.runId, projectSessionId: row.projectSessionId,
              kind: row.kind, target: row.target, state: row.state, rolledBack: true,
              alreadyRolledBack: true, acceptanceScore: row.evalResult?.score ?? null,
              reevalResult: row.reevalResult ? { ...row.reevalResult } : null } } };
          }
          if (!row.appliedAt) throw fail('E_CONFLICT', 'Only an applied proposal can be reevaluated.');
          if (!row.evalResult) throw fail('E_CONFLICT', 'The applied proposal has no acceptance score.');
          row.reevalClaimId = token;
          row.reevaluator = evaluator;
          return { value: { kind: 'claimed', candidate: candidateFor(db, row), acceptanceScore: row.evalResult.score,
            meta: { runId: row.runId, projectSessionId: row.projectSessionId, kind: row.kind, target: row.target } },
          changed: true };
        });
        if (claim.kind === 'rolled-back') return claim.view;
        const runnerFn = args.runEvals ?? runSelfEvals;
        // Score-drop rollback needs a measured score: a runner failure aborts
        // the re-evaluation (claim cleared) instead of rolling back blind.
        let outcome;
        try {
          const raw = runnerFn ? await runnerFn(claim.candidate) : await defaultSelfEvalRunner(claim.candidate, { minScore: SELF_EDIT_DEFAULT_MIN_SCORE });
          outcome = await normalizeEvalOutcome(raw, {
            suite: args.suite ?? raw?.suite ?? (runnerFn ? 'custom' : 'evals-harness'),
            minScore: SELF_EDIT_DEFAULT_MIN_SCORE,
          });
        } catch (err) {
          tx((db) => {
            const row = recordOf(db.selfEdits, proposalId);
            if (row?.reevalClaimId === token) { row.reevalClaimId = null; return { value: true, changed: true }; }
            return { value: true };
          });
          throw fail('E_STATE', `Re-evaluation runner failed: ${redactSecrets(String(err?.message ?? err)).slice(0, 200)}`);
        }
        const startedAt = emit.enabled ? performance.now() : 0;
        let rolledInfo;
        const valueOut = tx((db) => {
          const row = recordOf(db.selfEdits, proposalId);
          if (!row) throw unavailable();
          const acceptanceScore = row.evalResult?.score ?? claim.acceptanceScore;
          if (row.state === 'rolled-back' || row.reevalClaimId !== token) {
            return { value: { proposalId: row.id, runId: row.runId, projectSessionId: row.projectSessionId,
              kind: row.kind, target: row.target, state: row.state,
              rolledBack: row.state === 'rolled-back', alreadyRolledBack: row.state === 'rolled-back',
              acceptanceScore, reevalResult: row.reevalResult ? { ...row.reevalResult } : null } };
          }
          const at = now();
          const reevalResult = { ...outcome, at, epsilon, acceptanceScore };
          row.reevalResult = reevalResult;
          const shouldRollback = outcome.score < acceptanceScore - epsilon;
          if (shouldRollback) {
            restorePreviousInTx(db, row, workspace, { by: row.reevaluator ?? 'system', reason: 'auto-eval-drop', at });
            rolledInfo = { projectSessionId: row.projectSessionId };
          }
          row.reevalClaimId = null;
          return { value: { proposalId: row.id, runId: row.runId, projectSessionId: row.projectSessionId,
            kind: row.kind, target: row.target, state: row.state, rolledBack: shouldRollback,
            alreadyRolledBack: false, acceptanceScore, reevalResult: { ...reevalResult } }, changed: true };
        });
        if (emit.enabled && rolledInfo) {
          emit('selfedit.rolled_back', { runId: claim.meta.runId, projectSessionId: rolledInfo.projectSessionId,
            outcome: 'rolled-back',
            attributes: { proposalId, kind: claim.meta.kind, target: claim.meta.target } }, startedAt);
        }
        return valueOut;
      })();
      inflightReevals.set(proposalId, promise);
      try { return await promise; } finally { inflightReevals.delete(proposalId); }
    },
    // Idempotent per requestKey while a live (pending or approved-unconsumed,
    // unexpired) row exists: replay returns that row with created:false.
    // After denied/expired/consumed, a fresh request is a new row (a new
    // human-review cycle), never a resurrection of the terminal row.
    requestApproval(args) {
      fields(args, ['projectSessionId', 'runId', 'actionKind', 'targetKey', 'ttlMs', 'participantId'],
        ['projectSessionId', 'actionKind', 'targetKey']);
      const { projectSessionId, actionKind } = args;
      assertUuid(projectSessionId);
      if (args.runId != null) assertUuid(args.runId);
      if (!APPROVAL_KINDS.includes(actionKind)) throw input();
      const ttlMs = args.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
      if (!integer(ttlMs) || ttlMs < 1 || ttlMs > 24 * 60 * 60 * 1000) throw input();
      const targetKeyHash = approvalTargetHash(args.targetKey);
      const caller = callerOf(args.participantId);
      const requester = effectiveOf(caller);
      if (!requester) throw fail('E_POLICY', 'An approval request requires an identified requester.');
      authorize(projectSessionId);
      const startedAt = emit.enabled ? performance.now() : 0;
      let created = false;
      const value = tx((db) => {
        let run = null;
        if (args.runId != null) {
          run = runOf(db, args.runId);
          if (run.projectId !== projectSessionId) throw unavailable();
          assertRole(db, run, caller, 'editor');
        }
        const at = now();
        const atMs = Date.parse(at);
        const key = approvalRequestKey(projectSessionId, actionKind, targetKeyHash, requester);
        let changed = false;
        for (const row of Object.values(db.approvals)) {
          if (row.requestKey === key && expireApprovalRow(row, atMs)) changed = true;
        }
        const live = Object.values(db.approvals)
          .filter((row) => row.requestKey === key && !row.consumedAt
            && ['pending', 'approved'].includes(row.state))
          .sort((a, b) => String(b.requestedAt).localeCompare(String(a.requestedAt)))[0];
        if (live) return { value: { ...approvalView(live), created: false }, changed };
        const expiresAt = new Date(atMs + ttlMs).toISOString();
        const row = {
          id: randomUUID(), requestKey: key, projectSessionId, runId: args.runId ?? null,
          actionKind, targetKeyHash, requestedBy: requester, requestedByClaimed: caller.claimed ?? null,
          requestedAt: at, state: 'pending', decidedBy: null, decidedAt: null,
          ttlMs, expiresAt, consumedAt: null,
        };
        db.approvals[row.id] = row;
        created = true;
        return { value: { ...approvalView(row), created: true }, changed: true };
      });
      if (emit.enabled) {
        emit('safety.approval_requested', {
          ...(args.runId ? { runId: args.runId } : {}), projectSessionId, outcome: created ? 'created' : 'replayed',
          attributes: { approvalId: value.approvalId, actionKind, created },
        }, startedAt);
      }
      return value;
    },
    // Coordinator+ decides (multiplayer matrix; legacy mode passes like every
    // coordinator action). An identical replay returns the same row; a
    // different decision on a decided row is E_CONFLICT. Expired rows flip
    // to 'expired' (persisted via the marker return) and fail typed.
    decideApproval(args) {
      fields(args, ['approvalId', 'decision', 'participantId'], ['approvalId', 'decision']);
      assertUuid(args.approvalId);
      if (!['approved', 'denied'].includes(args.decision)) throw input();
      const caller = callerOf(args.participantId);
      const startedAt = emit.enabled ? performance.now() : 0;
      let decidedNow = null;
      const value = tx((db) => {
        const row = recordOf(db.approvals, args.approvalId);
        if (!row) throw unavailable();
        authorize(row.projectSessionId);
        let run = null;
        if (row.runId) {
          run = runOf(db, row.runId);
          assertRole(db, run, caller, 'coordinator');
        } else if (!effectiveOf(caller)) {
          throw fail('E_POLICY', 'Deciding a project approval requires an identified coordinator.');
        }
        const at = now();
        if (expireApprovalRow(row, Date.parse(at))) {
          return { value: { ...approvalBlocked('expired') }, changed: true };
        }
        if (row.state === 'expired') return { value: { ...approvalBlocked('expired') } };
        if (row.state === 'pending') {
          row.state = args.decision;
          row.decidedBy = effectiveOf(caller);
          row.decidedAt = at;
          decidedNow = { ...approvalView(row) };
          return { value: { ...approvalView(row), alreadyDecided: false }, changed: true };
        }
        if (row.state !== args.decision) {
          throw fail('E_CONFLICT', 'This approval was already decided differently.');
        }
        return { value: { ...approvalView(row), alreadyDecided: true } };
      });
      if (value.blocked) throwApprovalBlocked(value.blocked);
      if (emit.enabled && decidedNow) {
        emit('safety.approval_decided', {
          ...(decidedNow.runId ? { runId: decidedNow.runId } : {}),
          projectSessionId: decidedNow.projectSessionId, outcome: decidedNow.state,
          attributes: { approvalId: decidedNow.approvalId, actionKind: decidedNow.actionKind },
        }, startedAt);
      }
      return value;
    },
    listApprovals(args) {
      fields(args, ['projectSessionId', 'runId', 'state'], ['projectSessionId']);
      const { projectSessionId, runId } = args;
      assertUuid(projectSessionId);
      if (runId !== undefined) assertUuid(runId);
      if (args.state !== undefined && !['pending', 'approved', 'denied', 'expired'].includes(args.state)) throw input();
      const none = { projectSessionId, runId: runId ?? null, approvals: [] };
      if (!authorizeProjectOrNull(projectSessionId)) return none;
      if (runId !== undefined) {
        let run;
        try { run = tx((db) => ({ value: runOf(db, runId) })); }
        catch (err) {
          if (['E_NOT_FOUND', 'E_SCOPE'].includes(err?.code)) return none;
          throw err;
        }
        if (run.projectId !== projectSessionId) return none;
      }
      return tx((db) => {
        const atMs = Date.parse(now());
        let changed = false;
        for (const row of Object.values(db.approvals)) {
          if (row.projectSessionId === projectSessionId && expireApprovalRow(row, atMs)) changed = true;
        }
        const approvals = Object.values(db.approvals)
          .filter((row) => row.projectSessionId === projectSessionId
            && (runId === undefined || row.runId === runId || row.runId === null)
            && (args.state === undefined || row.state === args.state))
          .sort((a, b) => String(a.requestedAt).localeCompare(String(b.requestedAt))
            || String(a.id).localeCompare(String(b.id)))
          .map(approvalView);
        return { value: { projectSessionId, runId: runId ?? null, approvals }, changed };
      });
    },
    // One-time consumption, checked-and-marked inside this tx (the host
    // calls it immediately before dispatch; a crash between consume and
    // dispatch loses the approval fail-closed, never replays it).
    consumeApproval(args) {
      fields(args, ['projectSessionId', 'runId', 'followupId', 'actionKind', 'targetKey', 'participantId'],
        ['projectSessionId', 'actionKind', 'targetKey']);
      const { projectSessionId, actionKind } = args;
      assertUuid(projectSessionId);
      if (args.runId != null) assertUuid(args.runId);
      if (args.followupId != null && (typeof args.followupId !== 'string' || !args.followupId)) throw input();
      if (!APPROVAL_KINDS.includes(actionKind)) throw input();
      const targetKeyHash = approvalTargetHash(args.targetKey);
      const caller = callerOf(args.participantId);
      const requester = effectiveOf(caller);
      if (!requester) throw fail('E_POLICY', 'Consuming an approval requires an identified requester.');
      authorize(projectSessionId);
      const startedAt = emit.enabled ? performance.now() : 0;
      let consumedNow = null;
      const value = tx((db) => {
        let resolvedRunId = args.runId ?? null;
        if (args.followupId != null) {
          const followup = recordOf(db.followups, args.followupId);
          if (followup?.projectSessionId === projectSessionId && followup.runId) {
            resolvedRunId ??= followup.runId;
          }
        }
        if (resolvedRunId) {
          const run = runOf(db, resolvedRunId);
          if (run.projectId !== projectSessionId) return { value: { ...approvalBlocked('required') } };
          assertRole(db, run, caller, 'editor');
        }
        const at = now();
        const atMs = Date.parse(at);
        const key = approvalRequestKey(projectSessionId, actionKind, targetKeyHash, requester);
        let changed = false;
        const candidates = Object.values(db.approvals)
          .filter((row) => row.requestKey === key)
          .sort((a, b) => String(b.requestedAt).localeCompare(String(a.requestedAt)));
        for (const row of candidates) {
          if (expireApprovalRow(row, atMs)) changed = true;
        }
        const row = candidates.find((candidate) => !candidate.consumedAt
          && ['pending', 'approved'].includes(candidate.state)) ?? candidates[0];
        if (!row) return { value: { ...approvalBlocked('required') }, changed };
        if (row.runId && resolvedRunId && row.runId !== resolvedRunId) {
          return { value: { ...approvalBlocked('required') }, changed };
        }
        if (row.state === 'denied') return { value: { ...approvalBlocked('denied') }, changed };
        if (row.state === 'expired') return { value: { ...approvalBlocked('expired') }, changed };
        if (row.state !== 'approved' || row.consumedAt) {
          return { value: { ...approvalBlocked('required') }, changed };
        }
        row.consumedAt = at;
        consumedNow = { ...approvalView(row) };
        return { value: { ...approvalView(row) }, changed: true };
      });
      if (value.blocked) throwApprovalBlocked(value.blocked);
      if (emit.enabled && consumedNow) {
        emit('safety.approval_consumed', {
          ...(consumedNow.runId ? { runId: consumedNow.runId } : {}),
          projectSessionId: consumedNow.projectSessionId, outcome: 'consumed',
          attributes: { approvalId: consumedNow.approvalId, actionKind: consumedNow.actionKind },
        }, startedAt);
      }
      return value;
    },
    evidence(args) {
      fields(args, ['eventId', 'detail'], ['eventId']);
      const { eventId, detail = 'both' } = args;
      assertUuid(eventId);
      if (!['execution', 'verification', 'both'].includes(detail)) throw input();
      return tx((db) => {
        const event = recordOf(db.events, eventId);
        const none = { value: { state: 'unavailable', eventId } };
        if (!event) return none;
        try { runOf(db, event.runId); }
        catch (err) { if (['E_NOT_FOUND', 'E_SCOPE'].includes(err.code)) return none; throw err; }
        if (!event.receipt) return none;
        const { receipt } = event;
        // Additive only: surface a decision accepted for this exact receipt.
        const accepted = recordOf(db.operations, hash(['decision-accept', event.runId, eventId]));
        const acceptance = accepted?.value?.eventId && recordOf(db.events, accepted.value.eventId);
        const decision = acceptance?.runId === event.runId && acceptance.view?.decision
          && acceptance.view.replyTo === eventId
          ? { state: 'accepted', eventId: acceptance.view.eventId, ...acceptance.view.decision } : undefined;
        return { value: { eventId, state: 'found',
          ...(detail !== 'verification' ? { execution: receipt } : {}),
          ...(detail !== 'execution' ? { verification: { state: 'not_verified' } } : {}),
          ...(decision ? { decision } : {}) } };
      });
    },
    async observe(args) {
      fields(args, ['runId', 'projectSessionId', 'sessionId', 'turn', 'messageId'], ['runId', 'projectSessionId', 'sessionId']);
      const { runId, projectSessionId, sessionId, turn, messageId } = args;
      assertUuid(projectSessionId);
      const external = Object.hasOwn(args, 'messageId');
      if (typeof sessionId !== 'string' || (external
        ? !openCodeSessionId.test(sessionId) || typeof messageId !== 'string' || !openCodeMessageId.test(messageId) || Object.hasOwn(args, 'turn')
        : !session.test(sessionId) || !integer(turn) || turn < 1)) throw input();
      const key = hash(external ? ['opencode', projectSessionId, sessionId, messageId] : [projectSessionId, sessionId, turn]);
      // A nonzero exit over a completed Rack claim is a failure, whatever Rack
      // reported. Older receipts without a status normalize the same way here.
      const statusOf = (receipt) => receipt.status
        ?? (receipt.rackStatus === 'completed' && integer(receipt.exitCode) && receipt.exitCode !== 0 ? 'failed' : receipt.rackStatus);
      // Terminal tool result (UPSTREAM-VISIBILITY): additive exitCode +
      // tokensReported read back from the stored receipt (the single source
      // of truth). Unreported renders explicit null in this MCP-shaped
      // result — never 0, never display text — while the STORED receipt
      // keeps the legacy absent-field shape (see the minting site below).
      const resultOf = (old) => ({ state: 'terminal', eventId: old.view.eventId, status: statusOf(old.receipt),
        exitCode: old.receipt.exitCode ?? null, tokensReported: tokensReportedOf(old.receipt) });
      function binding(db) {
        const run = runOf(db, runId);
        if (run.projectId !== projectSessionId) throw unavailable();
        const attempt = recordOf(db.attempts, key);
        if (attempt && attempt.runId !== runId) throw fail('E_CONFLICT', 'That turn already belongs to another run.');
        const old = attempt?.eventId && db.events[attempt.eventId];
        if (attempt?.eventId && !old) throw fail('E_STATE', 'The receipt for that attempt could not be read.');
        return { run, attempt, old };
      }
      const startedAt = emit.enabled ? performance.now() : 0;
      const existing = tx((db) => ({ value: binding(db).old }));
      if (existing) {
        if (emit.enabled) {
          emit('run.observe_terminal', { runId, projectSessionId, sessionId, ...(external ? {} : { turn }),
            eventId: existing.view.eventId, outcome: 'replayed',
            attributes: { ...(external ? { messageId } : {}), status: statusOf(existing.receipt),
              execution: existing.receipt.execution, exitCode: existing.receipt.exitCode } }, startedAt);
        }
        return resultOf(existing);
      }
      let observed, atTarget, exitCode = null;
      if (external) {
        if (!observeOpenCode) throw fail('E_POLICY', 'OpenCode observation is not configured.');
        observed = await observeOpenCode(projectSessionId, sessionId, messageId);
        if (observed?.state !== 'pending' && (observed?.state !== 'terminal' || !terminal.has(observed.status))) {
          throw fail('E_STATUS', 'OpenCode did not confirm the turn.');
        }
        atTarget = true;
      } else {
        observed = await observe(projectSessionId, sessionId);
        if (observed?.sessionId === sessionId && observed.status === 'interrupted') {
          throw fail('E_LAUNCH_INTERRUPTED', 'The launch receipt survived, but completion is unverified. Review the worktree before starting new work.');
        }
        if (observed?.sessionId !== sessionId || (observed.turn != null && (!integer(observed.turn) || observed.turn < 1))
            || (observed.turn ?? 1) > turn || ['unavailable', 'launch-unknown'].includes(observed.status)) {
          throw fail('E_STATUS', 'Silka did not confirm that turn.');
        }
        atTarget = observed.turn === turn;
        const exit = observed.evidence?.observed?.exitCode;
        exitCode = integer(exit) ? exit : null;
      }
      const finished = atTarget && terminal.has(observed.status);
      const effective = observed.status === 'completed' && exitCode !== null && exitCode !== 0 ? 'failed' : observed.status;
      const execution = exitCode === null ? 'terminal_unknown' : 'exited';
      let observedOutcome;
      const value = tx((db) => {
        const { run, attempt: bound, old } = binding(db);
        if (old) {
          if (emit.enabled) {
            observedOutcome = { kind: 'replayed', eventId: old.view.eventId, status: statusOf(old.receipt),
              execution: old.receipt.execution, exitCode: old.receipt.exitCode };
          }
          return { value: resultOf(old) };
        }
        if (!atTarget) {
          if (emit.enabled) observedOutcome = { kind: 'pending' };
          return { value: { state: 'pending' } };
        }
        const attempt = bound ?? { runId, attemptId: randomUUID() };
        if (!finished) {
          if (!bound) { assertWriter(run); db.attempts[key] = attempt; }
          if (emit.enabled) observedOutcome = { kind: 'pending' };
          return { value: { state: 'pending' }, changed: !bound };
        }
        // Tokens-as-reported: stored only when the observed info actually
        // carried a complete usage report (see budget.mjs). Absent stays
        // absent on BOTH receipt shapes (full + view) — never 0, never
        // estimated — so every pre-existing stored receipt stays
        // byte-identical and still validates. This per-delegation field is
        // the source deriveSpend sums; the run-level spend at budget
        // marking is the separate `spentTokensReported` telemetry name.
        const tokensReported = tokensReportedOf(observed);
        const receipt = {
          receiptId: randomUUID(), projectId: run.projectId, runId,
          taskId: hash(external ? ['opencode', projectSessionId, sessionId] : [projectSessionId, sessionId]), attemptId: attempt.attemptId,
          binding: external ? { adapter: 'opencode', sessionId, messageId } : { adapter: 'agent-rack', sessionId, turn },
          observedAt: now(), status: effective, ...(external ? {} : { rackStatus: observed.status }), execution, exitCode,
          ...(tokensReported !== null ? { tokensReported } : {}),
        };
        const text = (external ? 'Terminal status in OpenCode: ' : 'Terminal status in Rack: ') + effective
          + (effective !== observed.status ? ' (reported ' + observed.status + ')' : '')
          + (exitCode === null ? '; exit code not confirmed.' : '; exit code ' + exitCode + '.');
        // Minting a new receipt is a journal write: only the writer node may.
        assertWriter(run);
        const eventId = append(db, run, { source: 'runtime', text,
          receipt: { execution, exitCode, verification: 'not_verified',
            ...(tokensReported !== null ? { tokensReported } : {}) } }, receipt);
        db.attempts[key] = { ...attempt, eventId };
        if (emit.enabled) observedOutcome = { kind: 'terminal', eventId, status: effective, execution, exitCode };
        return { value: { state: 'terminal', eventId, status: effective, exitCode, tokensReported }, changed: true };
      });
      if (emit.enabled && observedOutcome) {
        if (observedOutcome.kind === 'pending') {
          emit('run.observe_pending', { runId, projectSessionId, sessionId, ...(external ? {} : { turn }),
            outcome: 'pending', attributes: { ...(external ? { messageId } : {}) } }, startedAt);
        } else {
          emit('run.observe_terminal', { runId, projectSessionId, sessionId, ...(external ? {} : { turn }),
            eventId: observedOutcome.eventId, outcome: observedOutcome.kind,
            attributes: { ...(external ? { messageId } : {}), status: observedOutcome.status,
              execution: observedOutcome.execution, exitCode: observedOutcome.exitCode } }, startedAt);
        }
      }
      return value;
    },
  };
}

// @ts-check
// Run-store persistence interface (TRIAGE-A4A-RUN-STORE).
//
// Two backends behind one minimal interface, consumed by the factory in
// persistent-runs.mjs:
//   file  today's whole-file atomic rewrite of runs.json (DEFAULT).
//   log   append-only framed log beside runs.json, replayed on load.
//
// Interface contract (createRunStore -> { backend, transact, load }):
// - transact(fn): mkdir store dir (0o700), take the SAME cross-process lock
//   both backends used before this module (runs.json.lock via withFileLock),
//   load and normalize current state, call fn(db) where fn mutates db and
//   returns { value, changed }. If fn throws, nothing is committed. If
//   changed is false, nothing is written and no listener fires. If changed,
//   the new state is committed durably (file: writeDurableJson tmp+fsync+
//   rename; log: one writeSync append + fsync, see below) BEFORE transact
//   returns, then onCommit (if any) fires exactly once AFTER the lock is
//   released; onCommit errors are swallowed (a listener never breaks a
//   committed transaction). transact returns fn's value unchanged.
// - load(): read-only recovery load under the same lock; returns
//   { state, seq } (seq is null for the file backend, the durable log
//   sequence for the log backend). Loading may truncate a torn log tail
//   (recovery, log backend only).
// Backend selection: explicit factory option `runStore` wins; otherwise
// env SILKA_RUN_STORE ('log' -> log, unset/'file' -> file). runStore may be
// 'file'|'log' or { backend, compactionThresholdBytes, onCompactionStep,
// cache } (`cache:false` forces full log replay on every load).
//
// Log layout (same directory as runs.json):
//   runs.json           genesis evidence / file-backend primary. The log
//                       backend imports it once (genesis) and never writes it.
//   runs.log            append-only framed records.
//   runs.snapshot.json  compaction snapshot {version, seq, sha256, state}.
//   runs.json.lock      the shared lock (both backends).
// Frame format: uint32BE payloadLength || sha256(payload) (32 bytes) ||
// payload (UTF-8 JSON). Payloads: {seq, kind, ...} where kind is
//   genesis  seq 0, full imported state (only as the first frame of a log
//            with no snapshot; written in the same single append as the
//            first commit, never on a read-only transaction).
//   delta    seq = previous+1, {ops}: deterministic path-based set/delete
//            ops between pre- and post-transaction state.
//   snapshot seq = previous+1, full post-transaction state; chosen per
//            record when the delta payload exceeds DELTA_SNAPSHOT_FRACTION
//            of the full-state JSON size (or when delta self-verification
//            fails -- a delta that does not reproduce the post state is
//            never shipped).
// Commit protocol (log): serialize all frames for the transaction into ONE
// buffer, ONE writeSync append, fsync, close. Only then is the transaction
// acknowledged (transact returns / onCommit fires).
// Recovery precedence: snapshot (if any) is the base at its seq; log frames
// with seq <= snapshot seq are checksum/sequence-validated then skipped
// (crash after snapshot rename, before log replacement); frames with
// seq = snapshotSeq+1... apply in order. With no snapshot, the first frame
// must be genesis seq 0. With neither snapshot nor a non-empty log, the
// base is runs.json imported as genesis (seq 0, genesisPending).
// Torn tail: an incomplete frame or checksum failure on the LAST frame
// truncates the log to the last good offset (fsync) and recovery proceeds
// with the state before that frame. Corruption (bad checksum, bad JSON,
// sequence gap, invalid delta) on any NON-last frame, snapshot checksum
// mismatch, or a missing genesis fails closed with E_STATE (naming the
// byte offset where applicable); no partial state is served and the file
// is left untouched.
// Compaction (after a committed append pushes runs.log past
// compactionThresholdBytes, default 4 MiB), all under the lock:
//   1. write snapshot temp, fsync it     [hook: beforeSnapshotRename]
//   2. rename temp -> runs.snapshot.json, fsync directory
//                                        [hook: afterSnapshotRename]
//   3. write empty temp log, fsync, rename over runs.log, fsync directory
//                                        [hook: afterLogReplace]
// Crash invariants: before (2) the old snapshot/log pair is intact and the
// temp is an ignored orphan; between (2) and (3) the new snapshot seq S
// plus the old log (frames ..>=S) recover to the snapshot state (frames
// <=S skipped, any >S applied); after (3) snapshot S plus an empty log
// recover to the same state and the next record continues at S+1. The
// snapshot rename is the atomic commit point of compaction. Directory
// fsync is best-effort (EPERM on Windows, where rename is atomic anyway).
// onCompactionStep(step) is a test failpoint hook: throwing from it
// simulates a crash at that named step (the instance must be discarded).
// Validated cache (TRIAGE-A4B, log backend only, per store instance): the
// last state validated under the lock is cached with its snapshot stat
// identity and log tail position (validated logBytes + seq + last-frame
// hash). Every load revalidates both under the same lock before serving
// it; a transaction mutator always receives a fresh clone, never the
// cached object. On a snapshot match with a longer log, only frames
// after the cached seq are replayed (incremental); on any other mismatch
// (snapshot changed, log shrank, tail mismatch, incremental failure) the
// cache is discarded and a full replay runs. A commit failure of any
// kind invalidates the cache. Two instances (same or different
// processes) therefore converge through the lock + validation, never
// through shared memory. Lock-free readers of runs.json keep the A4a
// semantics: in log mode runs.json is genesis evidence and reads stale.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { withFileLock, writeDurableJson } from '../lock.mjs';
import { fail } from './run-primitives.mjs';

export const RUN_STORE_ENV = 'SILKA_RUN_STORE';
export const DEFAULT_COMPACTION_THRESHOLD_BYTES = 4 * 1024 * 1024;
export const DELTA_SNAPSHOT_FRACTION = 0.5;
export const LOG_FILE_NAME = 'runs.log';
export const SNAPSHOT_FILE_NAME = 'runs.snapshot.json';
const FRAME_HEADER_BYTES = 4 + 32;

/**
 * @typedef {{ id: string, projectId: string, events: string[] } & Record<string, unknown>} RunStoreRun
 * @typedef {{ runId: string, at: string, actor: unknown, view: { eventId: string, source: string, kind?: string } & Record<string, unknown>, receipt?: unknown } & Record<string, unknown>} RunStoreEvent
 * @typedef {{ id: string, runId: string, projectSessionId: string, repo: unknown, pr: unknown, eventId: string } & Record<string, unknown>} RunStoreFollowup
 * @typedef {{ runId: string, eventId: string } & Record<string, unknown>} RunStoreSetup
 * @typedef {{ fingerprint: string, value: unknown } & Record<string, unknown>} RunStoreOperation
 * @typedef {{ version: number, runs: Record<string, RunStoreRun>, events: Record<string, RunStoreEvent>, attempts: Record<string, unknown>, operations: Record<string, RunStoreOperation>, followups: Record<string, RunStoreFollowup>, setups: Record<string, RunStoreSetup>, variants: Record<string, unknown>, memory: Record<string, unknown>, presence: Record<string, unknown>, grants: Record<string, unknown>, selfEdits: Record<string, unknown>, selfEditConfig: Record<string, unknown>, approvals: Record<string, unknown>, semanticCache: Record<string, unknown> } & Record<string, unknown>} RunStoreState
 * @typedef {Record<string, unknown>} NormalizeRunsStateInput
 * @typedef {{ op: string, path: Array<string|number>, value?: unknown }} LogOp
 * @typedef {{ seq: number, kind: string, ops?: unknown, state?: unknown } & Record<string, unknown>} LogRecordPayload
 * @typedef {{ ok: true, payload: LogRecordPayload, total: number } | { ok: false, badChecksum?: boolean, total?: number }} FrameParseResult
 * @typedef {(step: string, info: { seq: number, snapshotFile: string, logFile: string }) => void} CompactionHook
 * @typedef {{ backend?: string, compactionThresholdBytes?: number, onCompactionStep?: CompactionHook, cache?: boolean }} RunStoreSpecObject
 * @typedef {string|RunStoreSpecObject|null|undefined} RunStoreOptionInput
 * @typedef {{ backend: string, compactionThresholdBytes: number, onCompactionStep: CompactionHook|null, cache: boolean }} ResolvedRunStoreSpec
 * @typedef {{ seq: number, state: RunStoreState }} LogSnapshot
 * @typedef {{ version: number, seq: number, state: unknown, sha256: string } & Record<string, unknown>} SnapshotEnvelope
 * @typedef {{ key: string, size: number }} StatIdentity
 * @typedef {{ seq: number, logBytes: number, genesisPending: boolean, genesisState: RunStoreState|null, state: RunStoreState, stateJson: string|null, snapshotKey: string|null, lastFrameOffset: number|null|undefined, tailHash: string|null }} LogCacheEntry
 * @typedef {{ state: RunStoreState, seq: number, genesisState: RunStoreState|null, genesisPending: boolean, logBytes: number, lastFrameOffset: number|null, tailHash: string|null }} LogLoadFullResult
 * @typedef {{ state: RunStoreState, seq: number|null, genesisState: RunStoreState|null, genesisPending: boolean, logBytes: number, lastFrameOffset?: number|null, tailHash?: string|null, _pre?: RunStoreState, _stateJson?: string|null, _exclusive?: boolean }} LoadedState
 * @typedef {{ state: RunStoreState, seq: number, genesisState: RunStoreState|null, genesisPending: boolean, logBytes: number }} LogLoadedState
 * @typedef {{ state: RunStoreState, seq: number|null, backend: string }} RunStoreLoadResult
 * @typedef {{ backend: string, directory: string, transact: (<T>(fn: (state: RunStoreState) => { value: T, changed?: boolean }) => T), load: () => RunStoreLoadResult }} RunStore
 */

/** @param {unknown} value */
const cloneJson = (value) => JSON.parse(JSON.stringify(value));
/** @param {Buffer} buf @returns {string} */
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

// runs.json shape validation + lazy additive tables. Moved verbatim (codes
// and messages) from the file backend's transaction in persistent-runs.mjs.
/**
 * @param {NormalizeRunsStateInput} db
 * @returns {RunStoreState}
 */
export function normalizeRunsState(db) {
  if (db?.version !== 1 || ['runs', 'events', 'attempts', 'operations'].some((key) =>
    !db[key] || typeof db[key] !== 'object' || Array.isArray(db[key]))) {
    throw fail('E_STATE', 'The run store is invalid.');
  }
  /** @type {Array<[string, string]>} */
  const tables = [
    ['followups', 'Invalid run follow-up state.'],
    ['setups', 'Invalid project setup state.'],
    ['variants', 'Invalid run variant state.'],
    ['memory', 'Invalid run memory index state.'],
    ['presence', 'Invalid run presence state.'],
    ['grants', 'Invalid run grant state.'],
    ['selfEdits', 'Invalid self-edit state.'],
    ['selfEditConfig', 'Invalid self-edit config state.'],
    ['approvals', 'Invalid approval state.'],
    ['semanticCache', 'Invalid semantic cache state.'],
  ];
  for (const [key, message] of tables) {
    if (!Object.hasOwn(db, key)) db[key] = {};
    if (!db[key] || typeof db[key] !== 'object' || Array.isArray(db[key])) throw fail('E_STATE', message);
  }
  return /** @type {RunStoreState} */ (db);
}

const emptyState = () => normalizeRunsState(
  { version: 1, runs: {}, events: {}, attempts: {}, operations: {} });

/**
 * @param {number} offset
 * @param {string} what
 * @returns {Error & { code: string, offset: number }}
 */
function corrupt(offset, what) {
  const err = /** @type {Error & { code: string, offset: number }} */ (fail('E_STATE', `The run log is corrupt at offset ${offset} (${what}).`));
  err.offset = offset;
  return err;
}

/**
 * @param {string} directory
 * @returns {void}
 */
function fsyncDir(directory) {
  try {
    const fd = fs.openSync(directory, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch { /* best-effort: EPERM on Windows; rename is atomic there */ }
}

/**
 * @param {string} file
 * @param {string} body
 * @param {string} tmpSuffix
 * @returns {string}
 */
function writeAllFsync(file, body, tmpSuffix) {
  const tmp = file + '.' + randomUUID() + tmpSuffix;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try { fs.writeFileSync(fd, body); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  return tmp;
}

// --- delta diff / apply -----------------------------------------------------
// Ops: {op:'set', path:[...], value} | {op:'delete', path:[...]}. Path
// segments are object keys (strings) or array indices (numbers). Traversal
// is deterministic: object keys in document order (a's keys, then
// b-only keys), array indices ascending,
// array tail deletions descending (so splices do not shift pending ops).
// Values JSON.stringify would drop (object properties) or turn into null
// (array elements): undefined / function / symbol. The pre-flip commit
// path JSON-round-tripped the post state before diffing, which normalized
// these away; diffing the raw mutator output must do the same so a delta
// reproduces exactly what a file-backend reload would serve.
/** @param {unknown} v @returns {boolean} */
const isJsonDropped = (v) => v === undefined || typeof v === 'function' || typeof v === 'symbol';
/**
 * @param {unknown} v
 * @returns {unknown}
 */
const jsonLeafValue = (v) => (isJsonDropped(v) ? null : cloneJson(v));

/**
 * @param {unknown} a
 * @param {unknown} b
 * @param {Array<string|number>} at
 * @param {LogOp[]} ops
 * @returns {void}
 */
function diffInto(a, b, at, ops) {
  if (a === b) return;
  if (isPlainObject(a) && isPlainObject(b)) {
    // Traversal order: a's keys in document order, then b-only keys in
    // b's document order. (A4a sorted keys; sorting ~500 record objects
    // per commit cost more than it bought — object ops are independent,
    // replay applies the stored order deterministically, and twin
    // stores built from the same disk state generate the same order.)
    for (const key of Object.keys(a)) {
      at.push(key);
      if (!Object.hasOwn(b, key) || isJsonDropped(b[key])) {
        ops.push({ op: 'delete', path: [...at] });
      } else diffInto(a[key], b[key], at, ops);
      at.pop();
    }
    for (const key of Object.keys(b)) {
      if (Object.hasOwn(a, key) || isJsonDropped(b[key])) continue;
      ops.push({ op: 'set', path: [...at, key], value: cloneJson(b[key]) });
    }
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const shared = Math.min(a.length, b.length);
    for (let i = 0; i < shared; i += 1) {
      at.push(i);
      diffInto(a[i], b[i], at, ops);
      at.pop();
    }
    for (let i = shared; i < b.length; i += 1) ops.push({ op: 'set', path: [...at, i], value: jsonLeafValue(b[i]) });
    for (let i = a.length - 1; i >= shared; i -= 1) ops.push({ op: 'delete', path: [...at, i] });
    return;
  }
  ops.push({ op: 'set', path: [...at], value: jsonLeafValue(b) });
}

/**
 * @param {unknown} pre
 * @param {unknown} post
 * @returns {LogOp[]}
 */
export function diffState(pre, post) {
  /** @type {LogOp[]} */
  const ops = [];
  diffInto(pre, post, [], ops);
  return ops;
}

/**
 * @param {unknown} state
 * @param {unknown} op
 * @returns {void}
 */
function applyOp(state, op) {
  if (!isPlainObject(op) || !Array.isArray(op.path) || op.path.length === 0
      || (op.op !== 'set' && op.op !== 'delete')) throw new Error('invalid op');
  /** @type {Record<string, unknown>|Array<unknown>} */
  let parent = /** @type {Record<string, unknown>|Array<unknown>} */ (state);
  for (let i = 0; i < op.path.length - 1; i += 1) {
    const seg = op.path[i];
    if (Array.isArray(parent)) {
      if (!Number.isSafeInteger(seg) || seg < 0 || seg >= parent.length) throw new Error('invalid path');
      parent = /** @type {Record<string, unknown>|Array<unknown>} */ (parent[seg]);
    } else if (isPlainObject(parent) && typeof seg === 'string' && Object.hasOwn(parent, seg)) {
      parent = /** @type {Record<string, unknown>|Array<unknown>} */ (parent[seg]);
    } else throw new Error('invalid path');
  }
  const last = op.path[op.path.length - 1];
  if (Array.isArray(parent)) {
    if (!Number.isSafeInteger(last) || last < 0 || last > parent.length) throw new Error('invalid index');
    if (op.op === 'set') parent[last] = cloneJson(op.value);
    else { if (last >= parent.length) throw new Error('invalid index'); parent.splice(last, 1); }
    return;
  }
  if (!isPlainObject(parent) || typeof last !== 'string') throw new Error('invalid path');
  if (op.op === 'set') parent[last] = cloneJson(op.value);
  else delete parent[last];
}

/**
 * @param {unknown} state
 * @param {unknown} ops
 * @returns {unknown}
 */
export function applyOps(state, ops) {
  if (!Array.isArray(ops)) throw new Error('invalid ops');
  for (const op of ops) applyOp(state, op);
  return state;
}

// Order-insensitive deep equality over JSON values (delta self-verification).
/**
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
function jsonEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => jsonEqual(v, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    return keys.every((k) => Object.hasOwn(b, k) && jsonEqual(a[k], b[k]));
  }
  return false;
}

// --- framing ----------------------------------------------------------------
/**
 * @param {unknown} payload
 * @returns {Buffer}
 */
function encodeFrame(payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const header = Buffer.alloc(FRAME_HEADER_BYTES);
  header.writeUInt32BE(body.length, 0);
  createHash('sha256').update(body).digest().copy(header, 4);
  return Buffer.concat([header, body]);
}

// Parse one frame at offset. Returns {ok, payload, total} or
// {ok:false, torn:true} when the frame is incomplete / fails its checksum
// (caller decides torn-tail vs corruption from whether more bytes follow).
/**
 * @param {Buffer} buf
 * @param {number} offset
 * @returns {FrameParseResult}
 */
function parseFrameAt(buf, offset) {
  const remaining = buf.length - offset;
  if (remaining < FRAME_HEADER_BYTES) return { ok: false };
  const len = buf.readUInt32BE(offset);
  if (remaining < FRAME_HEADER_BYTES + len) return { ok: false };
  const body = buf.subarray(offset + FRAME_HEADER_BYTES, offset + FRAME_HEADER_BYTES + len);
  const expected = buf.subarray(offset + 4, offset + FRAME_HEADER_BYTES);
  const actual = createHash('sha256').update(body).digest();
  if (!actual.equals(expected)) return { ok: false, badChecksum: true, total: FRAME_HEADER_BYTES + len };
  try {
    return { ok: true, payload: JSON.parse(body.toString('utf8')), total: FRAME_HEADER_BYTES + len };
  } catch {
    return { ok: false, badChecksum: true, total: FRAME_HEADER_BYTES + len };
  }
}

/**
 * @param {RunStoreOptionInput} runStore
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {ResolvedRunStoreSpec}
 */
export function resolveRunStoreSpec(runStore, env = process.env) {
  /** @type {RunStoreSpecObject} */
  let spec = {};
  if (typeof runStore === 'string') spec = { backend: runStore };
  else if (runStore !== undefined && runStore !== null) {
    if (!isPlainObject(runStore)) throw fail('E_INPUT', 'Invalid run store options.');
    spec = { ...runStore };
  }
  const fromEnv = env?.[RUN_STORE_ENV];
  let backend = spec.backend;
  if (backend === undefined) {
    if (fromEnv === undefined || fromEnv === 'file') backend = 'file';
    else if (fromEnv === 'log') backend = 'log';
    else throw fail('E_INPUT', `Invalid ${RUN_STORE_ENV} value; expected 'log' or 'file'.`);
  }
  if (backend !== 'file' && backend !== 'log') throw fail('E_INPUT', 'Invalid run store backend.');
  const threshold = spec.compactionThresholdBytes ?? DEFAULT_COMPACTION_THRESHOLD_BYTES;
  if (!Number.isSafeInteger(threshold) || threshold < 1) {
    throw fail('E_INPUT', 'Invalid run store compaction threshold.');
  }
  if (spec.onCompactionStep !== undefined && typeof spec.onCompactionStep !== 'function') {
    throw fail('E_INPUT', 'Invalid run store compaction hook.');
  }
  if (spec.cache !== undefined && typeof spec.cache !== 'boolean') {
    throw fail('E_INPUT', 'Invalid run store cache option.');
  }
  return {
    backend,
    compactionThresholdBytes: threshold,
    onCompactionStep: spec.onCompactionStep ?? null,
    // Validated log cache (default on; `cache:false` forces a full replay
    // on every load — used by twin tests and available as an operational
    // escape hatch. Ignored by the file backend, which never caches.)
    cache: spec.cache ?? true,
  };
}

/**
 * @param {{ directory?: string, runStore?: RunStoreOptionInput, env?: NodeJS.ProcessEnv, onCommit?: () => void }} [options]
 * @returns {RunStore}
 */
export function createRunStore({ directory, runStore, env, onCommit } = {}) {
  if (typeof directory !== 'string' || !directory) throw fail('E_INPUT', 'Invalid run store directory.');
  if (onCommit !== undefined && typeof onCommit !== 'function') throw fail('E_INPUT', 'Invalid run store listener.');
  const spec = resolveRunStoreSpec(runStore, env);
  const file = path.join(directory, 'runs.json');
  const lockPath = file + '.lock';
  const logFile = path.join(directory, LOG_FILE_NAME);
  const snapshotFile = path.join(directory, SNAPSHOT_FILE_NAME);

  /** @returns {RunStoreState|null} */
  function readJsonStateFile() {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) {
      if ((/** @type {{ code?: string }} */ (err)).code !== 'ENOENT') throw fail('E_STATE', 'The run store could not be read.');
      return null;
    }
  }

  /** @returns {LogSnapshot|null} */
  function readSnapshot() {
    /** @type {string} */
    let raw;
    try { raw = fs.readFileSync(snapshotFile, 'utf8'); } catch (err) {
      if ((/** @type {{ code?: string }} */ (err)).code === 'ENOENT') return null;
      throw fail('E_STATE', 'The run snapshot could not be read.');
    }
    /** @type {SnapshotEnvelope} */
    let env2;
    try { env2 = JSON.parse(raw); } catch { throw fail('E_STATE', 'The run snapshot is invalid.'); }
    if (!isPlainObject(env2) || env2.version !== 1 || !Number.isSafeInteger(env2.seq) || env2.seq < 0
        || !isPlainObject(env2.state) || typeof env2.sha256 !== 'string'
        || env2.sha256 !== sha256(Buffer.from(JSON.stringify(env2.state), 'utf8'))) {
      throw fail('E_STATE', 'The run snapshot is invalid.');
    }
    return { seq: env2.seq, state: normalizeRunsState(cloneJson(env2.state)) };
  }

  /**
   * @param {number} size
   * @returns {void}
   */
  function truncateLogTo(size) {
    const fd = fs.openSync(logFile, 'r+');
    try { fs.ftruncateSync(fd, size); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fsyncDir(/** @type {string} */ (directory));
  }

  // --- validated cache (TRIAGE-A4B) ---------------------------------------
  // Per-instance cache of the last state validated under the store lock.
  // Every loadLocked() call revalidates under the same lock before serving
  // it: the snapshot identity (dev/ino/size/mtime/ctime of
  // runs.snapshot.json; the snapshot seq is bound to that stat because a
  // compaction rename that changes seq also changes the stat, and the
  // cached seq is the seq that stat was validated against) and the log
  // tail position (byte size == cached validated logBytes with tail-hash
  // match over the last frame when it is <= 64 KiB, seq == cached seq).
  // A size match with a tail mismatch, a snapshot change, or a log shrink
  // (compaction replacement / torn-tail truncation by another writer)
  // never serves the cache: incremental replay from the cached seq is
  // attempted only when the snapshot identity still matches and the log
  // grew; anything else falls back to a full replay in loadLogLockedFull.
  // The cached state object is never handed to a mutator: a transaction
  // receives a fresh JSON.parse(stateJson) clone, so a throwing or
  // unchanged mutator cannot pollute the cache. The pristine cached
  // object is handed to the commit path only as the diff base.
  /** @type {LogCacheEntry|null} */
  let logCache = null;
  const TAIL_HASH_MAX_BYTES = 64 * 1024;

  /**
   * @param {string} target
   * @returns {StatIdentity|null}
   */
  function statIdentity(target) {
    try {
      const s = fs.statSync(target);
      return { key: `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`, size: s.size };
    } catch (err) {
      if ((/** @type {{ code?: string }} */ (err)).code === 'ENOENT') return null;
      // Unstatable file: force a cache miss so the full path surfaces the
      // same typed error it would have surfaced without a cache.
      return { key: 'unstatable', size: -1 };
    }
  }
  /** @param {StatIdentity|null} identity @returns {string|null} */
  const statKeyOf = (identity) => (identity ? identity.key : null);

  /**
   * @param {string} target
   * @param {number} start
   * @param {number} length
   * @returns {Buffer}
   */
  function readRangeAt(target, start, length) {
    const fd = fs.openSync(target, 'r');
    try {
      const buf = Buffer.alloc(length);
      let off = 0;
      while (off < length) {
        const n = fs.readSync(fd, buf, off, length - off, start + off);
        if (n <= 0) break;
        off += n;
      }
      return off === length ? buf : buf.subarray(0, off);
    } finally { fs.closeSync(fd); }
  }

  /**
   * @param {LogCacheEntry} ent
   * @returns {boolean}
   */
  function tailHashMatches(ent) {
    if (!ent.tailHash || ent.lastFrameOffset === null || ent.lastFrameOffset === undefined) return true;
    const len = ent.logBytes - ent.lastFrameOffset;
    if (len < 0) return false;
    const slice = readRangeAt(logFile, ent.lastFrameOffset, len);
    return slice.length === len && sha256(slice) === ent.tailHash;
  }

  // Log load. Caller holds the lock. Returns {state, seq, genesisState,
  // genesisPending, logBytes}.
  /** @returns {LogLoadFullResult} */
  function loadLogLockedFull() {
    const snapshot = readSnapshot();
    /** @type {Buffer|null} */
    let buf = null;
    try { buf = fs.readFileSync(logFile); } catch (err) { if ((/** @type {{ code?: string }} */ (err)).code !== 'ENOENT') throw err; }
    if (!snapshot && (!buf || buf.length === 0)) {
      const imported = readJsonStateFile();
      const state = imported === null ? emptyState() : normalizeRunsState(imported);
      return { state, seq: 0, genesisState: cloneJson(state), genesisPending: true, logBytes: 0,
        lastFrameOffset: null, tailHash: null };
    }
    /** @type {RunStoreState|null} */
    let state = snapshot ? cloneJson(snapshot.state) : null;
    const snapshotSeq = snapshot ? snapshot.seq : null;
    let lastSeq = snapshotSeq ?? 0;
    /** @type {number|null} */
    let prevSeq = null;
    let offset = 0;
    let goodOffset = 0;
    /** @type {number|null} */
    let lastFrameOffset = null;
    const len = buf ? buf.length : 0;
    while (offset < len) {
      const frame = parseFrameAt(/** @type {Buffer} */ (buf), offset);
      if (!frame.ok) {
        // Torn tail only when nothing valid can follow: an incomplete
        // frame, or a checksum/JSON failure on a frame ending at EOF.
        const extendsToEof = !frame.total || offset + frame.total >= len;
        if (extendsToEof) { truncateLogTo(offset); break; }
        throw corrupt(offset, 'checksum failure in a non-last record');
      }
      const p = frame.payload;
      if (!isPlainObject(p) || !Number.isSafeInteger(p.seq) || p.seq < 0
          || !['genesis', 'delta', 'snapshot'].includes(p.kind)) throw corrupt(offset, 'invalid record');
      const skipping = snapshotSeq !== null && p.seq <= snapshotSeq;
      if (skipping) {
        if (prevSeq !== null && p.seq !== prevSeq + 1) throw corrupt(offset, 'sequence gap');
        if (p.kind === 'genesis' && p.seq !== 0) throw corrupt(offset, 'invalid genesis sequence');
      } else {
        const expected = prevSeq === null
          ? (snapshotSeq !== null ? snapshotSeq + 1 : 0)
          : prevSeq + 1;
        if (p.seq !== expected) throw corrupt(offset, 'sequence gap');
        if (prevSeq === null && snapshotSeq === null && p.kind !== 'genesis') {
          throw corrupt(offset, 'missing genesis record');
        }
        try {
          if (p.kind === 'genesis') {
            if (state !== null) throw new Error('genesis after state');
            state = normalizeRunsState(cloneJson(p.state));
          } else if (p.kind === 'delta') {
            if (state === null) throw new Error('delta without state');
            applyOps(state, p.ops);
            state = normalizeRunsState(state);
          } else {
            state = normalizeRunsState(cloneJson(p.state));
          }
        } catch (err) {
          const failure = /** @type {{ code?: string, message?: string }} */ (err);
          if (failure?.code === 'E_STATE') throw corrupt(offset, /** @type {string} */ (failure.message));
          throw corrupt(offset, 'invalid record payload');
        }
        lastSeq = p.seq;
      }
      prevSeq = p.seq;
      lastFrameOffset = offset;
      offset += frame.total;
      goodOffset = offset;
    }
    if (state === null) {
      // Log held only a torn genesis fragment (truncated above to empty)
      // and there is no snapshot: the untouched runs.json is the base.
      const imported = readJsonStateFile();
      const base = imported === null ? emptyState() : normalizeRunsState(imported);
      return { state: base, seq: 0, genesisState: cloneJson(base), genesisPending: true,
        logBytes: goodOffset, lastFrameOffset: null, tailHash: null };
    }
    const tailHash = lastFrameOffset !== null && buf && goodOffset - lastFrameOffset <= TAIL_HASH_MAX_BYTES
      ? sha256(buf.subarray(lastFrameOffset, goodOffset)) : null;
    return { state, seq: lastSeq, genesisState: null, genesisPending: false, logBytes: goodOffset,
      lastFrameOffset, tailHash };
  }

  // Incremental tail replay from a validated cache entry (see the cache
  // contract above). Mutates ent.state in place; on any failure the caller
  // discards ent (logCache = null) and falls back to a full replay, which
  // re-derives the same corrupt/torn verdict from disk. A torn last frame
  // truncates exactly as a full load would.
  /**
   * @param {LogCacheEntry} ent
   * @param {number} logSize
   * @returns {LoadedState|null}
   */
  function loadLogIncremental(ent, logSize) {
    const start = ent.logBytes;
    const buf = readRangeAt(logFile, start, logSize - start);
    if (buf.length !== logSize - start) return null;
    let state = ent.state;
    let expected = ent.genesisPending ? 0 : ent.seq + 1;
    let goodOffset = start;
    let lastSeq = ent.seq;
    let lastOff = ent.lastFrameOffset;
    let applied = false;
    let rel = 0;
    while (rel < buf.length) {
      const frameStart = start + rel;
      const frame = parseFrameAt(buf, rel);
      if (!frame.ok) {
        const extendsToEof = !frame.total || rel + frame.total >= buf.length;
        if (extendsToEof) { truncateLogTo(frameStart); break; }
        return null;
      }
      const p = frame.payload;
      if (!isPlainObject(p) || !Number.isSafeInteger(p.seq) || p.seq !== expected
          || !['genesis', 'delta', 'snapshot'].includes(p.kind)) return null;
      if (p.kind === 'genesis' && p.seq !== 0) return null;
      if (ent.genesisPending && !applied && p.kind !== 'genesis') return null;
      try {
        if (p.kind === 'genesis') {
          state = normalizeRunsState(cloneJson(p.state));
        } else if (p.kind === 'delta') {
          applyOps(state, p.ops);
          state = normalizeRunsState(state);
        } else {
          state = normalizeRunsState(cloneJson(p.state));
        }
      } catch { return null; }
      ent.state = state;
      applied = true;
      lastSeq = p.seq;
      expected = p.seq + 1;
      lastOff = frameStart;
      rel += frame.total;
      goodOffset = start + rel;
    }
    ent.seq = lastSeq;
    ent.logBytes = goodOffset;
    ent.genesisPending = false;
    ent.genesisState = null;
    ent.stateJson = JSON.stringify(state);
    if (applied && lastOff !== null && lastOff !== undefined) {
      ent.lastFrameOffset = lastOff;
      ent.tailHash = goodOffset - lastOff <= TAIL_HASH_MAX_BYTES
        ? sha256(buf.subarray(lastOff - start, goodOffset - start)) : null;
    }
    return { state: JSON.parse(/** @type {string} */ (ent.stateJson)), seq: ent.seq, genesisState: null,
      genesisPending: false, logBytes: ent.logBytes, _pre: ent.state,
      _stateJson: ent.stateJson, _exclusive: true };
  }

  // Cache-aware log load (under the lock). Serves the validated cache only
  // on an exact snapshot-identity + log-size + tail-hash match; otherwise
  // incremental replay when the log grew under the same snapshot, else a
  // full replay that (re)populates the cache.
  /** @returns {LoadedState} */
  function loadLogLocked() {
    if (!spec.cache) {
      const loaded = loadLogLockedFull();
      return { state: loaded.state, seq: loaded.seq,
        genesisState: loaded.genesisState, genesisPending: loaded.genesisPending,
        logBytes: loaded.logBytes, _pre: loaded.state,
        _stateJson: null, _exclusive: false };
    }
    const snapId = statIdentity(snapshotFile);
    const snapKey = statKeyOf(snapId);
    const logId = statIdentity(logFile);
    const logSize = logId ? logId.size : 0;
    if (logCache && snapKey === logCache.snapshotKey) {
      if (logSize === logCache.logBytes && tailHashMatches(logCache)) {
        // stateJson is built lazily: a fresh-instance full load hands its
        // replayed state straight to the caller (see the alias handling
        // in transact), so serializing here would tax every read-only
        // fresh load for a cache that is usually discarded with the
        // instance. The first hit-clone (or the first commit) builds it.
        if (!logCache.stateJson) logCache.stateJson = JSON.stringify(logCache.state);
        return { state: JSON.parse(logCache.stateJson), seq: logCache.seq,
          genesisState: logCache.genesisPending ? logCache.genesisState : null,
          genesisPending: logCache.genesisPending, logBytes: logCache.logBytes,
          _pre: logCache.state, _stateJson: logCache.stateJson, _exclusive: true };
      }
      if (logSize > logCache.logBytes) {
        const inc = loadLogIncremental(logCache, logSize);
        if (inc) return inc;
        logCache = null;
      }
    }
    const loaded = loadLogLockedFull();
    // stateJson stays null (lazy, see the hit path): the caller receives
    // the replayed state object itself, which is also the cached object
    // (_pre === state, NOT exclusive). transact() handles that alias by
    // cloning a pre-image before the mutator runs and restoring the
    // cache object if the mutator throws or reports no change; load()
    // clones because _exclusive is false here.
    logCache = { seq: loaded.seq, logBytes: loaded.logBytes,
      genesisPending: loaded.genesisPending, genesisState: loaded.genesisState,
      state: loaded.state, stateJson: null,
      snapshotKey: snapKey, lastFrameOffset: loaded.lastFrameOffset ?? null,
      tailHash: loaded.tailHash ?? null };
    return { state: loaded.state, seq: loaded.seq,
      genesisState: loaded.genesisState, genesisPending: loaded.genesisPending,
      logBytes: loaded.logBytes, _pre: logCache.state,
      _stateJson: null, _exclusive: false };
  }

  /** @returns {LoadedState} */
  function loadFileLocked() {
    const raw = readJsonStateFile();
    return { state: raw === null ? emptyState() : normalizeRunsState(raw), seq: null,
      genesisState: null, genesisPending: false, logBytes: 0, _exclusive: true };
  }

  const loadLocked = () => (spec.backend === 'log' ? loadLogLocked() : loadFileLocked());

  /**
   * @param {string} name
   * @param {{ seq: number, snapshotFile: string, logFile: string }} info
   * @returns {void}
   */
  function step(name, info) { spec.onCompactionStep?.(name, info); }

  /**
   * @param {RunStoreState} state
   * @param {number} seq
   * @returns {number}
   */
  function compactLogLocked(state, seq) {
    const envelope = { version: 1, seq,
      sha256: sha256(Buffer.from(JSON.stringify(state), 'utf8')), state };
    const tmp = writeAllFsync(snapshotFile, JSON.stringify(envelope), '.tmp');
    step('beforeSnapshotRename', { seq, snapshotFile, logFile });
    fs.renameSync(tmp, snapshotFile);
    fsyncDir(/** @type {string} */ (directory));
    step('afterSnapshotRename', { seq, snapshotFile, logFile });
    const emptyTmp = writeAllFsync(logFile, '', '.tmp');
    fs.renameSync(emptyTmp, logFile);
    fsyncDir(/** @type {string} */ (directory));
    step('afterLogReplace', { seq, snapshotFile, logFile });
    return 0;
  }

  // Commit path (TRIAGE-A4B): preBase is the pristine validated cached
  // state (never handed to the mutator); postDb is the mutator's raw
  // output. Diff/verify run against json-normalized semantics: postJson
  // is the exact serialization a file-backend commit would write, delta
  // ops carry JSON-normalized values, and a delta is shipped only when
  // applying it to preBase reproduces postDb (jsonEqual, or exact
  // serialization equality which additionally proves normalization).
  // Verification applies ops to preBase in place under the lock: on
  // success preBase IS the new cached state (no extra whole-state clone);
  // on failure or snapshot fallback it is discarded for a fresh parse of
  // postJson. Any throw invalidates the cache in transact(), so a failed
  // append or a compaction failpoint can never leave a mutated cache
  // serving state the disk does not have.
  /**
   * @param {LogLoadedState} loaded
   * @param {RunStoreState} preBase
   * @param {RunStoreState} postDb
   * @returns {{ seq: number, logBytes: number }}
   */
  function commitLogLocked(loaded, preBase, postDb) {
    /** @type {Buffer[]} */
    const frameBuffers = [];
    let seq = loaded.seq;
    if (loaded.genesisPending) {
      // Encode before verification mutates preBase in place.
      frameBuffers.push(encodeFrame({ seq: 0, kind: 'genesis', state: loaded.genesisState }));
    }
    seq += 1;
    const postJson = JSON.stringify(postDb);
    const ops = diffState(preBase, postDb);
    let record = /** @type {LogRecordPayload} */ ({ seq, kind: 'delta', ops });
    const deltaBytes = Buffer.byteLength(JSON.stringify(record), 'utf8');
    const fullBytes = Buffer.byteLength(postJson, 'utf8');
    let verified = false;
    if (deltaBytes <= DELTA_SNAPSHOT_FRACTION * fullBytes) {
      try {
        applyOps(preBase, ops);
        verified = jsonEqual(preBase, postDb) || JSON.stringify(preBase) === postJson;
      } catch { verified = false; }
    }
    /** @type {RunStoreState} */
    let newState;
    if (verified) {
      newState = preBase;
    } else {
      record = { seq, kind: 'snapshot', state: postDb };
      newState = JSON.parse(postJson);
    }
    const recordBuffer = encodeFrame(record);
    frameBuffers.push(recordBuffer);
    const genesisBytes = frameBuffers.length > 1 ? frameBuffers[0]?.length ?? 0 : 0;
    const buffer = frameBuffers.length > 1 ? Buffer.concat(frameBuffers) : /** @type {Buffer} */ (frameBuffers[0]);
    const existed = fs.existsSync(logFile);
    const fd = fs.openSync(logFile, 'a', 0o600);
    let written;
    try {
      written = fs.writeSync(fd, buffer, 0, buffer.length);
      if (written === buffer.length) fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    if (written !== buffer.length) {
      throw fail('E_STATE', 'The run log append was incomplete; the transaction was not acknowledged.');
    }
    if (!existed) fsyncDir(/** @type {string} */ (directory));
    let logBytes = loaded.logBytes + buffer.length;
    let compacted = false;
    if (logBytes > spec.compactionThresholdBytes) {
      logBytes = compactLogLocked(newState, seq);
      compacted = true;
    }
    if (logCache) {
      logCache.state = newState;
      logCache.stateJson = postJson;
      logCache.seq = seq;
      logCache.genesisPending = false;
      logCache.genesisState = null;
      if (compacted) {
        logCache.snapshotKey = statKeyOf(statIdentity(snapshotFile));
        logCache.logBytes = 0;
        logCache.lastFrameOffset = null;
        logCache.tailHash = null;
      } else {
        logCache.logBytes = loaded.logBytes + buffer.length;
        logCache.lastFrameOffset = loaded.logBytes + genesisBytes;
        logCache.tailHash = recordBuffer.length <= TAIL_HASH_MAX_BYTES
          ? sha256(recordBuffer) : null;
      }
    }
    return { seq, logBytes };
  }

  /**
   * @template T
   * @param {(state: RunStoreState) => { value: T, changed?: boolean }} fn
   * @returns {T}
   */
  function transact(fn) {
    if (typeof fn !== 'function') throw fail('E_INPUT', 'Invalid run transaction.');
    fs.mkdirSync(/** @type {string} */ (directory), { recursive: true, mode: 0o700 });
    let committed = false;
    const value = withFileLock(lockPath, () => {
      const loaded = loadLocked();
      const db = loaded.state;
      // Log diff base: the pristine validated cache object when db is an
      // exclusive clone (cache hit / incremental). On a fresh full load
      // db IS the cached object (alias): clone a pre-image before the
      // mutator runs and restore the cache object from it if the mutator
      // throws or reports no change, so neither outcome can pollute the
      // cache with uncommitted mutations.
      /** @type {RunStoreState|null} */
      let preBase = null;
      let aliased = false;
      if (spec.backend === 'log') {
        if (loaded._pre && loaded._pre !== db) preBase = loaded._pre;
        else { preBase = cloneJson(db); aliased = true; }
      }
      const restoreAliasedCache = () => {
        if (aliased && preBase && logCache && logCache.state === db) logCache.state = preBase;
      };
      /** @type {T} */
      let result;
      /** @type {boolean|undefined} */
      let changed;
      try {
        ({ value: result, changed } = fn(db));
      } catch (err) {
        restoreAliasedCache();
        throw err;
      }
      if (changed) {
        if (spec.backend === 'log') {
          try { commitLogLocked(/** @type {LogLoadedState} */ (loaded), /** @type {RunStoreState} */ (preBase), db); }
          catch (err) { logCache = null; throw err; }
        } else {
          writeDurableJson(file, db);
        }
        committed = true;
      } else {
        restoreAliasedCache();
      }
      return result;
    });
    if (committed && onCommit) {
      try { onCommit(); } catch { /* a listener never breaks a committed tx */ }
    }
    return value;
  }

  /** @returns {RunStoreLoadResult} */
  function load() {
    fs.mkdirSync(/** @type {string} */ (directory), { recursive: true, mode: 0o700 });
    return withFileLock(lockPath, () => {
      const loaded = loadLocked();
      return { state: loaded._exclusive ? loaded.state : cloneJson(loaded.state),
        seq: loaded.seq, backend: spec.backend };
    });
  }

  return { backend: spec.backend, directory, transact, load };
}

// Convenience recovery read (tests/diagnostics): replay a log store from
// disk under its lock, truncating a torn tail exactly as a transaction
// load would. Returns { state, seq }.
/**
 * @param {string} directory
 * @returns {RunStoreLoadResult}
 */
export function recoverLogState(directory) {
  return createRunStore({ directory, runStore: 'log' }).load();
}

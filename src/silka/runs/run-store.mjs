// @ts-check
// Both backends share runs.json.lock. Commit changed transactions durably
// before releasing the lock, then notify exactly once. A callback failure
// cannot undo a commit. Throws and unchanged transactions write nothing.
// File mode replaces runs.json atomically. Log mode imports it once and
// can repair a torn tail during load. Explicit options override SILKA_RUN_STORE.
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
//   delta    seq = previous+1, {ops}: what the draft of the transaction
//            changed, as path-based set/delete ops (see draft.mjs).
//   snapshot seq = previous+1, full post-transaction state; chosen per
//            record when the delta payload exceeds DELTA_SNAPSHOT_FRACTION
//            of the full-state JSON size.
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
// Cache, both backends, per store instance: the last state read or committed,
// with the identity (inode, size, times) of the files it came from. Nobody can
// change that state, because a transaction works on a draft. While the files
// keep their identity, a transaction reads the cache without the lock, and one
// that changes nothing never takes it. One that changes something takes the lock
// and looks at the files again: if another process wrote in between, the
// transaction runs again on the new state, so its function must not have effects
// outside. When only the log grew, only the new frames are read. Any failure of a
// commit drops the cache. Two processes converge through the lock and the files,
// never through shared memory. Lock-free readers of runs.json read a stale state
// in log mode, where it is only genesis evidence.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { withFileLock, writeDurableJson } from '../lock.mjs';
import { applyOps, createDraft, draftOps, released } from './draft.mjs';
import { fail } from './run-primitives.mjs';

const RUN_STORE_ENV = 'SILKA_RUN_STORE';
const DEFAULT_COMPACTION_THRESHOLD_BYTES = 4 * 1024 * 1024;
const DELTA_SNAPSHOT_FRACTION = 0.5;
export const LOG_FILE_NAME = 'runs.log';
export const SNAPSHOT_FILE_NAME = 'runs.snapshot.json';
const FRAME_HEADER_BYTES = 4 + 32;

/**
 * @typedef {{ id: string, projectId: string, events: string[] } & Record<string, unknown>} RunStoreRun
 * @typedef {{ runId: string, at: string, actor: unknown, view: { eventId: string, source: string, kind?: string } & Record<string, unknown>, receipt?: unknown } & Record<string, unknown>} RunStoreEvent
 * @typedef {{ id: string, runId: string, projectSessionId: string, repo: unknown, pr: unknown, eventId: string } & Record<string, unknown>} RunStoreFollowup
 * @typedef {{ runId: string, eventId: string } & Record<string, unknown>} RunStoreSetup
 * @typedef {{ fingerprint: string, value: unknown } & Record<string, unknown>} RunStoreOperation
 * @typedef {{ version: number, runs: Record<string, RunStoreRun>, events: Record<string, RunStoreEvent>, attempts: Record<string, unknown>, operations: Record<string, RunStoreOperation>, followups: Record<string, RunStoreFollowup>, coordinators: Record<string, import('./wake-store.mjs').WakeState>, ensembles: Record<string, import('./ensemble-methods.mjs').Ensemble>, setups: Record<string, RunStoreSetup>, variants: Record<string, unknown>, memory: Record<string, unknown>, presence: Record<string, unknown>, grants: Record<string, unknown>, selfEdits: Record<string, unknown>, selfEditConfig: Record<string, unknown>, approvals: Record<string, unknown>, semanticCache: Record<string, unknown> } & Record<string, unknown>} RunStoreState
 * @typedef {Record<string, unknown>} NormalizeRunsStateInput
 * @typedef {{ seq: number, kind: string, ops?: unknown, state?: unknown } & Record<string, unknown>} LogRecordPayload
 * @typedef {{ ok: true, payload: LogRecordPayload, total: number } | { ok: false, badChecksum?: boolean, total?: number }} FrameParseResult
 * @typedef {(step: string, info: { seq: number, snapshotFile: string, logFile: string }) => void} CompactionHook
 * @typedef {{ backend?: string, compactionThresholdBytes?: number, onCompactionStep?: CompactionHook, cache?: boolean }} RunStoreSpecObject
 * @typedef {string|RunStoreSpecObject|null|undefined} RunStoreOptionInput
 * @typedef {{ backend: string, compactionThresholdBytes: number|undefined, onCompactionStep: CompactionHook|null, cache: boolean }} ResolvedRunStoreSpec
 * @typedef {{ seq: number, state: RunStoreState }} LogSnapshot
 * @typedef {{ version: number, seq: number, state: unknown, sha256: string } & Record<string, unknown>} SnapshotEnvelope
 * @typedef {{ key: string, size: number }} StatIdentity
 * @typedef {{ state: RunStoreState, seq: number, genesisPending: boolean, logBytes: number, lastFrameOffset: number|null, tailHash: string|null, bytes: number, files: string, snapshotKey: string }} LoadedState `bytes` is about the size of the state as JSON
 * @typedef {{ state: RunStoreState, seq: number|null, backend: string }} RunStoreLoadResult
 * @typedef {{ backend: string, directory: string, transact: (<T>(fn: (state: RunStoreState) => { value: T, changed?: boolean }, alone?: boolean) => T), load: () => RunStoreLoadResult, seq: () => number|null, peek: () => RunStoreState }} RunStore
 */

/** @param {unknown} value */
const cloneJson = (value) => JSON.parse(JSON.stringify(value));
/** @param {Buffer} buf @returns {string} */
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

// runs.json shape validation + lazy additive tables. Moved verbatim (codes
// and messages) from the file backend's transaction in persistent-runs.mjs.
/** @param {NormalizeRunsStateInput} db @returns {RunStoreState} */
function normalizeRunsState(db) {
  if (db?.version !== 1 || ['runs', 'events', 'attempts', 'operations'].some((key) =>
    !db[key] || typeof db[key] !== 'object' || Array.isArray(db[key]))) {
    throw fail('E_STATE', 'The run store is invalid.');
  }
  /** @type {Array<[string, string]>} */
  const tables = [
    ['followups', 'Invalid run follow-up state.'],
    ['coordinators', 'Invalid coordinator state.'],
    ['ensembles', 'Invalid ensemble state.'],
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

/** @param {number} offset @param {string} what @returns {Error & { code: string, offset: number }} */
function corrupt(offset, what) {
  const err = /** @type {Error & { code: string, offset: number }} */ (fail('E_STATE', `The run log is corrupt at offset ${offset} (${what}).`));
  err.offset = offset;
  return err;
}

/** @param {string} directory @returns {void} */
function fsyncDir(directory) {
  try {
    const fd = fs.openSync(directory, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch { /* best-effort: EPERM on Windows; rename is atomic there */ }
}

/** @param {string} file @param {string} body @param {string} tmpSuffix @returns {string} */
function writeAllFsync(file, body, tmpSuffix) {
  const tmp = file + '.' + randomUUID() + tmpSuffix;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try { fs.writeFileSync(fd, body); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  return tmp;
}

// --- framing ----------------------------------------------------------------
/** @param {unknown} payload @returns {Buffer} */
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
/** @param {Buffer} buf @param {number} offset @returns {FrameParseResult} */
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

/** @param {RunStoreOptionInput} runStore @param {NodeJS.ProcessEnv} [env] @param {string} [directory] @returns {ResolvedRunStoreSpec} */
function resolveRunStoreSpec(runStore, env = process.env, directory = '') {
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
    // A journal that began as one file stays so until somebody asks for the log, because an older Silka may
    // still have it open. Every other one is a log: writing costs what changed, not what the journal holds.
    if (fromEnv === undefined) backend = !directory || fs.existsSync(path.join(directory, LOG_FILE_NAME)) || !fs.existsSync(path.join(directory, 'runs.json')) ? 'log' : 'file';
    else if (fromEnv === 'file') backend = 'file';
    else if (fromEnv === 'log') backend = 'log';
    else throw fail('E_INPUT', `Invalid ${RUN_STORE_ENV} value; expected 'log' or 'file'.`);
  }
  if (backend !== 'file' && backend !== 'log') throw fail('E_INPUT', 'Invalid run store backend.');
  const threshold = spec.compactionThresholdBytes;
  if (threshold !== undefined && (!Number.isSafeInteger(threshold) || threshold < 1)) throw fail('E_INPUT', 'Invalid run store compaction threshold.');
  if (spec.onCompactionStep !== undefined && typeof spec.onCompactionStep !== 'function') {
    throw fail('E_INPUT', 'Invalid run store compaction hook.');
  }
  if (spec.cache !== undefined && typeof spec.cache !== 'boolean') throw fail('E_INPUT', 'Invalid run store cache option.');
  return {
    backend,
    compactionThresholdBytes: threshold,
    onCompactionStep: spec.onCompactionStep ?? null,
    // `cache:false` reads everything again on every transaction; twin tests use it.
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
  const spec = resolveRunStoreSpec(runStore, env, directory);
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
    return { seq: env2.seq, state: normalizeRunsState(env2.state) };
  }

  /** @param {number} size @returns {void} */
  function truncateLogTo(size) {
    const fd = fs.openSync(logFile, 'r+');
    try { fs.ftruncateSync(fd, size); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fsyncDir(/** @type {string} */ (directory));
  }

  /** @type {LoadedState|null} */
  let cache = null;
  const TAIL_HASH_MAX_BYTES = 64 * 1024;

  /** @param {string} target @returns {StatIdentity} */
  function statIdentity(target) {
    const s = fs.statSync(target, { bigint: true, throwIfNoEntry: false });
    return s ? { key: `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`, size: Number(s.size) } : { key: '-', size: 0 };
  }
  /** Which files the state comes from, exactly as they are now. */
  const filesNow = () => {
    if (spec.backend !== 'log') return statIdentity(file).key;
    // The log changes last in every commit and in every compaction, so it speaks for both files.
    const log = statIdentity(logFile).key;
    return log === '-' ? '-|' + statIdentity(snapshotFile).key : log;
  };

  /** @param {string} target @param {number} start @param {number} length @returns {Buffer} */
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

  /** @param {LoadedState} ent @returns {boolean} */
  function tailHashMatches(ent) {
    if (!ent.tailHash || ent.lastFrameOffset === null) return true;
    const len = ent.logBytes - ent.lastFrameOffset;
    const slice = readRangeAt(logFile, ent.lastFrameOffset, len);
    return slice.length === len && sha256(slice) === ent.tailHash;
  }

  // Log load. Caller holds the lock.
  /** @returns {Omit<LoadedState, 'files'|'snapshotKey'|'bytes'>} */
  function loadLogLockedFull() {
    const snapshot = readSnapshot();
    /** @type {Buffer|null} */
    let buf = null;
    try { buf = fs.readFileSync(logFile); } catch (err) { if ((/** @type {{ code?: string }} */ (err)).code !== 'ENOENT') throw err; }
    if (!snapshot && (!buf || buf.length === 0)) {
      const imported = readJsonStateFile();
      const state = imported === null ? emptyState() : normalizeRunsState(imported);
      return { state, seq: 0, genesisPending: true, logBytes: 0,
        lastFrameOffset: null, tailHash: null };
    }
    /** @type {RunStoreState|null} */
    let state = snapshot ? snapshot.state : null;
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
        if (prevSeq === null && snapshotSeq === null && p.kind !== 'genesis') throw corrupt(offset, 'missing genesis record');
        try {
          if (p.kind === 'genesis') {
            if (state !== null) throw new Error('genesis after state');
            state = normalizeRunsState(/** @type {NormalizeRunsStateInput} */ (p.state));
          } else if (p.kind === 'delta') {
            if (state === null) throw new Error('delta without state');
            state = normalizeRunsState(applyOps(state, p.ops, null));
          } else {
            state = normalizeRunsState(/** @type {NormalizeRunsStateInput} */ (p.state));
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
      return { state: base, seq: 0, genesisPending: true,
        logBytes: goodOffset, lastFrameOffset: null, tailHash: null };
    }
    const tailHash = lastFrameOffset !== null && buf && goodOffset - lastFrameOffset <= TAIL_HASH_MAX_BYTES
      ? sha256(buf.subarray(lastFrameOffset, goodOffset)) : null;
    return { state, seq: lastSeq, genesisPending: false, logBytes: goodOffset,
      lastFrameOffset, tailHash };
  }

  /**
   * Only the frames that another process added. Null when that is not what happened, and a full load decides.
   * @param {LoadedState} ent @returns {Omit<LoadedState, 'files'|'snapshotKey'|'bytes'>|null}
   */
  function loadLogIncremental(ent) {
    const start = ent.logBytes;
    const size = statIdentity(logFile).size;
    if (size < start || !tailHashMatches(ent)) return null;
    const buf = readRangeAt(logFile, start, size - start);
    if (buf.length !== size - start) return null;
    let { state, seq, genesisPending, lastFrameOffset, tailHash } = ent;
    // What this replay made is its own; the state of the cache stays as it was for whoever still reads it.
    const mine = new Set();
    let rel = 0;
    while (rel < buf.length) {
      const frame = parseFrameAt(buf, rel);
      if (!frame.ok) {
        if (frame.total && rel + frame.total < buf.length) return null;
        truncateLogTo(start + rel);
        break;
      }
      const p = frame.payload;
      if (!isPlainObject(p) || p.seq !== (genesisPending ? 0 : seq + 1) || !['genesis', 'delta', 'snapshot'].includes(p.kind)
        || (p.kind === 'genesis') !== genesisPending) return null;
      try {
        state = normalizeRunsState(p.kind === 'delta' ? applyOps(state, p.ops, mine) : /** @type {NormalizeRunsStateInput} */ (p.state));
      } catch { return null; }
      genesisPending = false;
      seq = p.seq;
      lastFrameOffset = start + rel;
      tailHash = frame.total <= TAIL_HASH_MAX_BYTES ? sha256(buf.subarray(rel, rel + frame.total)) : null;
      rel += frame.total;
    }
    return { state, seq, genesisPending, logBytes: start + rel, lastFrameOffset, tailHash };
  }

  /** The state on disk. The caller holds the lock. @returns {LoadedState} */
  function loadLocked() {
    if (spec.backend === 'file') {
      const files = filesNow();
      if (cache?.files === files) return cache;
      const raw = readJsonStateFile();
      return remember({ state: raw === null ? emptyState() : normalizeRunsState(raw), seq: 0, genesisPending: false, logBytes: 0,
        lastFrameOffset: null, tailHash: null, bytes: 0, files, snapshotKey: '' });
    }
    if (cache?.files === filesNow()) return cache;
    const snapshot = statIdentity(snapshotFile);
    const known = cache?.snapshotKey === snapshot.key ? cache : null;
    const fresh = (known && loadLogIncremental(known)) ?? loadLogLockedFull();
    // Loading can cut a torn end, so the identity comes after it. At least this many bytes, when nothing was removed.
    return remember({ ...fresh, bytes: known?.bytes ?? snapshot.size, files: filesNow(), snapshotKey: snapshot.key });
  }

  /** @param {LoadedState} loaded @returns {LoadedState} */
  function remember(loaded) {
    cache = spec.cache ? loaded : null;
    return loaded;
  }

  /** @param {string} name @param {{ seq: number, snapshotFile: string, logFile: string }} info @returns {void} */
  function step(name, info) { spec.onCompactionStep?.(name, info); }

  /** @param {RunStoreState} state @param {number} seq @returns {number} */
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

  /**
   * Writes what a transaction changed. The state that stays in memory is the old one plus the very
   * operations that went to disk, so that a replay gives the same.
   * @param {LoadedState} loaded @param {import('./draft.mjs').Op[]} ops
   */
  function commitLocked(loaded, ops) {
    const state = applyOps(loaded.state, ops);
    if (spec.backend === 'file') {
      writeDurableJson(file, state);
      remember({ ...loaded, state, files: filesNow() });
      return;
    }
    const seq = loaded.seq + 1;
    let record = encodeFrame({ seq, kind: 'delta', ops });
    let { bytes } = loaded;
    if (record.length > DELTA_SNAPSHOT_FRACTION * bytes) {
      const full = encodeFrame({ seq, kind: 'snapshot', state });
      bytes = full.length;
      if (record.length > DELTA_SNAPSHOT_FRACTION * bytes) record = full;
    }
    const genesis = loaded.genesisPending ? encodeFrame({ seq: 0, kind: 'genesis', state: loaded.state }) : null;
    const buffer = genesis ? Buffer.concat([genesis, record]) : record;
    const existed = loaded.logBytes > 0 || fs.existsSync(logFile);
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
    const logBytes = loaded.logBytes + buffer.length;
    const next = { state, seq, genesisPending: false, bytes };
    // A snapshot writes the whole state, so a large one waits for as much log as it weighs itself.
    if (logBytes > (spec.compactionThresholdBytes ?? Math.max(DEFAULT_COMPACTION_THRESHOLD_BYTES, bytes))) {
      compactLogLocked(state, seq);
      const snapshot = statIdentity(snapshotFile);
      remember({ ...next, bytes: snapshot.size, logBytes: 0, lastFrameOffset: null, tailHash: null, files: filesNow(), snapshotKey: snapshot.key });
    } else {
      remember({ ...next, logBytes, lastFrameOffset: logBytes - record.length, tailHash: record.length <= TAIL_HASH_MAX_BYTES ? sha256(record) : null,
        files: filesNow(), snapshotKey: loaded.snapshotKey });
    }
  }

  /** @template T @param {(state: RunStoreState) => { value: T, changed?: boolean }} fn @param {RunStoreState} state */
  function attempt(fn, state) {
    const draft = createDraft(state);
    const { value, changed } = fn(draft);
    return { value: released(value), ops: changed ? draftOps(draft) : null };
  }

  /**
   * @template T
   * @param {(state: RunStoreState) => { value: T, changed?: boolean }} fn
   * @param {boolean} [alone] run once and under the lock, because it also writes outside the store
   * @returns {T}
   */
  function transact(fn, alone = false) {
    if (typeof fn !== 'function') throw fail('E_INPUT', 'Invalid run transaction.');
    const known = !alone && cache?.files === filesNow() ? cache : null;
    let done = known && attempt(fn, known.state);
    if (done && !done.ops) return done.value;
    if (!known) fs.mkdirSync(/** @type {string} */ (directory), { recursive: true, mode: 0o700 });
    const result = withFileLock(lockPath, () => {
      const loaded = loadLocked();
      if (!done || loaded !== known) done = attempt(fn, loaded.state);
      if (done.ops) {
        try { commitLocked(loaded, done.ops); } catch (err) { cache = null; throw err; }
      }
      return done;
    });
    if (result.ops && onCommit) {
      try { onCommit(); } catch { /* a listener never breaks a committed tx */ }
    }
    return result.value;
  }

  /** @returns {LoadedState} */
  function current() {
    if (cache?.files === filesNow()) return cache;
    fs.mkdirSync(/** @type {string} */ (directory), { recursive: true, mode: 0o700 });
    return withFileLock(lockPath, loadLocked);
  }
  /** Only to compare: what a commit did not touch keeps its identity. Nobody may change or keep it. */
  const peek = () => current().state;
  const seq = () => spec.backend === 'log' ? current().seq : null;
  /** @returns {RunStoreLoadResult} */
  const load = () => ({ state: cloneJson(current().state), seq: seq(), backend: spec.backend });

  return { backend: spec.backend, directory, transact, load, seq, peek };
}

// Convenience recovery read (tests/diagnostics): replay a log store from
// disk under its lock, truncating a torn tail exactly as a transaction
// load would. Returns { state, seq }.
/** @param {string} directory @returns {RunStoreLoadResult} */
export function recoverLogState(directory) {
  return createRunStore({ directory, runStore: 'log' }).load();
}

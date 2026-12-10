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
// 'file'|'log' or { backend, compactionThresholdBytes, onCompactionStep }.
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

const cloneJson = (value) => JSON.parse(JSON.stringify(value));
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

// runs.json shape validation + lazy additive tables. Moved verbatim (codes
// and messages) from the file backend's transaction in persistent-runs.mjs.
export function normalizeRunsState(db) {
  if (db?.version !== 1 || ['runs', 'events', 'attempts', 'operations'].some((key) =>
    !db[key] || typeof db[key] !== 'object' || Array.isArray(db[key]))) {
    throw fail('E_STATE', 'The run store is invalid.');
  }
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
  return db;
}

const emptyState = () => normalizeRunsState(
  { version: 1, runs: {}, events: {}, attempts: {}, operations: {} });

function corrupt(offset, what) {
  const err = fail('E_STATE', `The run log is corrupt at offset ${offset} (${what}).`);
  err.offset = offset;
  return err;
}

function fsyncDir(directory) {
  try {
    const fd = fs.openSync(directory, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch { /* best-effort: EPERM on Windows; rename is atomic there */ }
}

function writeAllFsync(file, body, tmpSuffix) {
  const tmp = file + '.' + randomUUID() + tmpSuffix;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try { fs.writeFileSync(fd, body); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  return tmp;
}

function atomicReplaceWithFsyncDir(file, body, tmpSuffix = '.tmp') {
  const tmp = writeAllFsync(file, body, tmpSuffix);
  try {
    fs.renameSync(tmp, file);
    fsyncDir(path.dirname(file));
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* orphan ignored on recovery */ }
    throw err;
  }
}

// --- delta diff / apply -----------------------------------------------------
// Ops: {op:'set', path:[...], value} | {op:'delete', path:[...]}. Path
// segments are object keys (strings) or array indices (numbers). Traversal
// is deterministic: object keys in sorted order, array indices ascending,
// array tail deletions descending (so splices do not shift pending ops).
function diffInto(a, b, at, ops) {
  if (a === b) return;
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    for (const key of keys) {
      if (!Object.hasOwn(b, key)) ops.push({ op: 'delete', path: [...at, key] });
      else if (!Object.hasOwn(a, key)) ops.push({ op: 'set', path: [...at, key], value: cloneJson(b[key]) });
      else diffInto(a[key], b[key], [...at, key], ops);
    }
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    const shared = Math.min(a.length, b.length);
    for (let i = 0; i < shared; i += 1) diffInto(a[i], b[i], [...at, i], ops);
    for (let i = shared; i < b.length; i += 1) ops.push({ op: 'set', path: [...at, i], value: cloneJson(b[i]) });
    for (let i = a.length - 1; i >= shared; i -= 1) ops.push({ op: 'delete', path: [...at, i] });
    return;
  }
  ops.push({ op: 'set', path: at, value: cloneJson(b) });
}

export function diffState(pre, post) {
  const ops = [];
  diffInto(pre, post, [], ops);
  return ops;
}

function applyOp(state, op) {
  if (!isPlainObject(op) || !Array.isArray(op.path) || op.path.length === 0
      || (op.op !== 'set' && op.op !== 'delete')) throw new Error('invalid op');
  let parent = state;
  for (let i = 0; i < op.path.length - 1; i += 1) {
    const seg = op.path[i];
    if (Array.isArray(parent)) {
      if (!Number.isSafeInteger(seg) || seg < 0 || seg >= parent.length) throw new Error('invalid path');
      parent = parent[seg];
    } else if (isPlainObject(parent) && typeof seg === 'string' && Object.hasOwn(parent, seg)) {
      parent = parent[seg];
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

export function applyOps(state, ops) {
  if (!Array.isArray(ops)) throw new Error('invalid ops');
  for (const op of ops) applyOp(state, op);
  return state;
}

// Order-insensitive deep equality over JSON values (delta self-verification).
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

export function resolveRunStoreSpec(runStore, env = process.env) {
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
  return {
    backend,
    compactionThresholdBytes: threshold,
    onCompactionStep: spec.onCompactionStep ?? null,
  };
}

export function createRunStore({ directory, runStore, env, onCommit } = {}) {
  if (typeof directory !== 'string' || !directory) throw fail('E_INPUT', 'Invalid run store directory.');
  if (onCommit !== undefined && typeof onCommit !== 'function') throw fail('E_INPUT', 'Invalid run store listener.');
  const spec = resolveRunStoreSpec(runStore, env);
  const file = path.join(directory, 'runs.json');
  const lockPath = file + '.lock';
  const logFile = path.join(directory, LOG_FILE_NAME);
  const snapshotFile = path.join(directory, SNAPSHOT_FILE_NAME);

  function readJsonStateFile() {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) {
      if (err.code !== 'ENOENT') throw fail('E_STATE', 'The run store could not be read.');
      return null;
    }
  }

  function readSnapshot() {
    let raw;
    try { raw = fs.readFileSync(snapshotFile, 'utf8'); } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw fail('E_STATE', 'The run snapshot could not be read.');
    }
    let env2;
    try { env2 = JSON.parse(raw); } catch { throw fail('E_STATE', 'The run snapshot is invalid.'); }
    if (!isPlainObject(env2) || env2.version !== 1 || !Number.isSafeInteger(env2.seq) || env2.seq < 0
        || !isPlainObject(env2.state) || typeof env2.sha256 !== 'string'
        || env2.sha256 !== sha256(Buffer.from(JSON.stringify(env2.state), 'utf8'))) {
      throw fail('E_STATE', 'The run snapshot is invalid.');
    }
    return { seq: env2.seq, state: normalizeRunsState(cloneJson(env2.state)) };
  }

  function truncateLogTo(size) {
    const fd = fs.openSync(logFile, 'r+');
    try { fs.ftruncateSync(fd, size); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fsyncDir(directory);
  }

  // Log load. Caller holds the lock. Returns {state, seq, genesisState,
  // genesisPending, logBytes}.
  function loadLogLocked() {
    const snapshot = readSnapshot();
    let buf = null;
    try { buf = fs.readFileSync(logFile); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (!snapshot && (!buf || buf.length === 0)) {
      const imported = readJsonStateFile();
      const state = imported === null ? emptyState() : normalizeRunsState(imported);
      return { state, seq: 0, genesisState: cloneJson(state), genesisPending: true, logBytes: 0 };
    }
    let state = snapshot ? cloneJson(snapshot.state) : null;
    const snapshotSeq = snapshot ? snapshot.seq : null;
    let lastSeq = snapshotSeq ?? 0;
    let prevSeq = null;
    let offset = 0;
    let goodOffset = 0;
    const len = buf ? buf.length : 0;
    while (offset < len) {
      const frame = parseFrameAt(buf, offset);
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
          if (err?.code === 'E_STATE') throw corrupt(offset, err.message);
          throw corrupt(offset, 'invalid record payload');
        }
        lastSeq = p.seq;
      }
      prevSeq = p.seq;
      offset += frame.total;
      goodOffset = offset;
    }
    if (state === null) {
      // Log held only a torn genesis fragment (truncated above to empty)
      // and there is no snapshot: the untouched runs.json is the base.
      const imported = readJsonStateFile();
      const base = imported === null ? emptyState() : normalizeRunsState(imported);
      return { state: base, seq: 0, genesisState: cloneJson(base), genesisPending: true,
        logBytes: goodOffset };
    }
    return { state, seq: lastSeq, genesisState: null, genesisPending: false, logBytes: goodOffset };
  }

  function loadFileLocked() {
    const raw = readJsonStateFile();
    return { state: raw === null ? emptyState() : normalizeRunsState(raw), seq: null,
      genesisState: null, genesisPending: false, logBytes: 0 };
  }

  const loadLocked = () => (spec.backend === 'log' ? loadLogLocked() : loadFileLocked());

  function step(name, info) { spec.onCompactionStep?.(name, info); }

  function compactLogLocked(state, seq) {
    const envelope = { version: 1, seq,
      sha256: sha256(Buffer.from(JSON.stringify(state), 'utf8')), state };
    const tmp = writeAllFsync(snapshotFile, JSON.stringify(envelope), '.tmp');
    step('beforeSnapshotRename', { seq, snapshotFile, logFile });
    fs.renameSync(tmp, snapshotFile);
    fsyncDir(directory);
    step('afterSnapshotRename', { seq, snapshotFile, logFile });
    const emptyTmp = writeAllFsync(logFile, '', '.tmp');
    fs.renameSync(emptyTmp, logFile);
    fsyncDir(directory);
    step('afterLogReplace', { seq, snapshotFile, logFile });
    return 0;
  }

  function commitLogLocked(loaded, preImage, postState) {
    const frames = [];
    let seq = loaded.seq;
    if (loaded.genesisPending) {
      frames.push({ seq: 0, kind: 'genesis', state: loaded.genesisState });
    }
    seq += 1;
    const ops = diffState(preImage, postState);
    let record = { seq, kind: 'delta', ops };
    const deltaBytes = Buffer.byteLength(JSON.stringify(record), 'utf8');
    const fullBytes = Buffer.byteLength(JSON.stringify(postState), 'utf8');
    let verified = false;
    if (deltaBytes <= DELTA_SNAPSHOT_FRACTION * fullBytes) {
      try { verified = jsonEqual(applyOps(cloneJson(preImage), ops), postState); }
      catch { verified = false; }
    }
    if (!verified) record = { seq, kind: 'snapshot', state: postState };
    frames.push(record);
    const buffer = Buffer.concat(frames.map(encodeFrame));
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
    if (!existed) fsyncDir(directory);
    let logBytes = loaded.logBytes + buffer.length;
    if (logBytes > spec.compactionThresholdBytes) {
      logBytes = compactLogLocked(postState, seq);
    }
    return { seq, logBytes };
  }

  function transact(fn) {
    if (typeof fn !== 'function') throw fail('E_INPUT', 'Invalid run transaction.');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    let committed = false;
    const value = withFileLock(lockPath, () => {
      const loaded = loadLocked();
      const db = loaded.state;
      const preImage = spec.backend === 'log' ? cloneJson(db) : null;
      const { value: result, changed } = fn(db);
      if (changed) {
        if (spec.backend === 'log') {
          commitLogLocked(loaded, preImage, cloneJson(db));
        } else {
          writeDurableJson(file, db);
        }
        committed = true;
      }
      return result;
    });
    if (committed && onCommit) {
      try { onCommit(); } catch { /* a listener never breaks a committed tx */ }
    }
    return value;
  }

  function load() {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    return withFileLock(lockPath, () => {
      const loaded = loadLocked();
      return { state: cloneJson(loaded.state), seq: loaded.seq, backend: spec.backend };
    });
  }

  return { backend: spec.backend, directory, transact, load };
}

// Convenience recovery read (tests/diagnostics): replay a log store from
// disk under its lock, truncating a torn tail exactly as a transaction
// load would. Returns { state, seq }.
export function recoverLogState(directory) {
  return createRunStore({ directory, runStore: 'log' }).load();
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { withFileLock, writeAtomic } from './lock.mjs';
import { silkaConfigDir } from './paths.mjs';

/** Notes per session: one file per session, so two sessions do not block each other (FR-SN-01). */
export const NOTE_PAGE = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

export function notesDir() {
  return path.join(silkaConfigDir(), 'notes');
}

/** Global file before FR-SN-01; only migration reads. */
export function legacyNotesFile() {
  return path.join(silkaConfigDir(), 'notes.jsonl');
}

function fileKey(sessionId) {
  return String(sessionId).replace(/[^A-Za-z0-9_-]/g, '_');
}

function sessionFile(sessionId) {
  return path.join(notesDir(), `${fileKey(sessionId)}.jsonl`);
}

function sessionLock(file) {
  return file.replace(/\.jsonl$/, '.lock');
}

function listFiles() {
  try {
    return fs.readdirSync(notesDir()).filter((name) => name.endsWith('.jsonl')).map((name) => path.join(notesDir(), name));
  } catch {
    return [];
  }
}

function parseLines(text) {
  return String(text).split(/\r?\n/).filter(Boolean).flatMap((line) => {
    try {
      const note = JSON.parse(line);
      return note && typeof note === 'object' ? [note] : [];
    } catch {
      return [];
    }
  });
}

function readFile(file) {
  try {
    return parseLines(fs.readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
}

function writeFile(file, notes) {
  const body = notes.map((note) => JSON.stringify(note)).join('\n');
  writeAtomic(file, body ? `${body}\n` : '');
}

/** Session files that marry the id (exact or prefix as before). */
function matchFiles(sessionId) {
  if (!sessionId) return listFiles();
  const key = fileKey(sessionId);
  const all = listFiles();
  const exact = all.find((file) => path.basename(file, '.jsonl') === key);
  return exact ? [exact] : all.filter((file) => path.basename(file, '.jsonl').startsWith(key));
}

export function appendNote({ sessionId, text, kind, workspace }) {
  const note = {
    id: crypto.randomUUID(),
    sessionId: String(sessionId),
    text: String(text),
    at: new Date().toISOString(),
    read: false,
  };
  if (kind) note.kind = String(kind);
  if (workspace) note.workspace = String(workspace);
  const file = sessionFile(sessionId);
  return withFileLock(sessionLock(file), () => {
    const notes = readFile(file);
    notes.push(note);
    writeFile(file, notes);
    return note;
  });
}

/**
 * silka_notes response for a session: maximum NOTE_PAGE unread notes
 * (most recent) and the number of those left out. With markRead only
 * The ones that are returned are marked as read; the others remain unread.
 */
export function managerNotes({ sessionId, markRead = true, limit = NOTE_PAGE } = {}) {
  const files = matchFiles(sessionId);
  if (files.length !== 1) {
    return { sessionId: sessionId ? String(sessionId) : null, notes: [], omitted: 0, ambiguous: files.length > 1 };
  }
  const file = files[0];
  return withFileLock(sessionLock(file), () => {
    const notes = readFile(file);
    const pending = notes.filter((note) => note.read === false);
    const shown = pending.slice(-limit);
    const omitted = pending.length - shown.length;
    if (markRead && shown.length) {
      const ids = new Set(shown.map((note) => note.id));
      writeFile(file, notes.map((note) => (ids.has(note.id) ? { ...note, read: true } : note)));
    }
    const result = {
      sessionId: notes[0]?.sessionId ?? path.basename(file, '.jsonl'),
      notes: shown,
      omitted,
    };
    if (omitted) result.hint = `There are ${omitted} notes more unread; call again with sessionId to see them.`;
    return result;
  });
}

/** Conteques per session (total and unread), never the text of the notes (FR-SN-02). */
export function notesSummary() {
  const sessions = listFiles().map((file) => {
    const notes = readFile(file);
    return {
      sessionId: notes[0]?.sessionId ?? path.basename(file, '.jsonl'),
      total: notes.length,
      unread: notes.filter((note) => note.read === false).length,
    };
  }).filter((row) => row.total > 0);
  return { sessions, hint: 'Ask for notes from a session with sessionId.' };
}

/** Read notes: Fake all sessions (or one). With markRead make them. */
export function unreadNotes({ sessionId, markRead = true } = {}) {
  const pending = [];
  for (const file of matchFiles(sessionId)) {
    withFileLock(sessionLock(file), () => {
      const notes = readFile(file);
      const unread = notes.filter((note) => note.read === false);
      if (!unread.length) return;
      pending.push(...unread);
      if (markRead) {
        const ids = new Set(unread.map((note) => note.id));
        writeFile(file, notes.map((note) => (ids.has(note.id) ? { ...note, read: true } : note)));
      }
    });
  }
  return pending;
}

function sameWorkspace(a, b) {
  if (!a || !b) return false;
  const norm = (value) => path.resolve(String(value)).replaceAll('\\', '/').replace(/\/$/, '').toLowerCase();
  return norm(a) === norm(b);
}

function allNotes() {
  return listFiles().flatMap((file) => readFile(file));
}

/** User insertions into a workspace, the newest in the end. */
export function recentInsertions(workspace, sinceMs = 2 * 60 * 60 * 1000) {
  const cutoff = Date.now() - sinceMs;
  return allNotes().filter((note) => {
    if (note.kind !== 'insertion' || !note.workspace) return false;
    if (workspace && !sameWorkspace(note.workspace, workspace)) return false;
    const at = Date.parse(note.at);
    return Number.isFinite(at) && at >= cutoff;
  });
}

export function unreadSessionIds() {
  return new Set(allNotes().filter((note) => note.read === false && note.sessionId).map((note) => note.sessionId));
}

/** Delete the notes from a session (merged or discarded task). */
export function deleteSessionNotes(sessionId) {
  for (const file of matchFiles(sessionId).filter((f) => path.basename(f, '.jsonl') === fileKey(sessionId))) {
    withFileLock(sessionLock(file), () => {
      fs.rmSync(file, { force: true });
    });
  }
}

/**
 * Volatile (FR-SN-03). `sessions` is the list of the hub; if it is not an array it does not
 * `closedSessionIds` are sessions whose tasks were merged or discarded.
 */
export function pruneNotes({ sessions, closedSessionIds = [], now = Date.now() } = {}) {
  if (!Array.isArray(sessions)) return { removed: 0 };
  const live = new Map(sessions.filter((s) => s?.sessionId).map((s) => [fileKey(s.sessionId), s]));
  const closed = new Set([...closedSessionIds].map(fileKey));
  let removed = 0;
  for (const file of listFiles()) {
    const key = path.basename(file, '.jsonl');
    withFileLock(sessionLock(file), () => {
      const notes = readFile(file);
      const unread = notes.filter((note) => note.read === false).length;
      const session = live.get(key);
      let drop = false;
      if (closed.has(key)) drop = true;
      else if (session) drop = session.status === 'cancelled' && unread === 0;
      else if (unread === 0) drop = true;
      else {
        let mtime = now;
        try { mtime = fs.statSync(file).mtimeMs; } catch { /* without file there's nothing to delete */ }
        drop = now - mtime > DAY_MS;
      }
      if (drop) {
        fs.rmSync(file, { force: true });
        removed += 1;
      }
    });
  }
  return { removed };
}

/**
 * Single migration of notes.jsonl (FR-SN-01): distribute notes per session,
 * discards the notices of conflict (now state) and those of sessions that already
 * The global file is renombed so that it does not migrate again.
 */
export function migrateLegacyNotes({ liveSessionIds } = {}) {
  const legacy = legacyNotesFile();
  if (!fs.existsSync(legacy)) return { migrated: 0, discarded: 0 };
  const live = liveSessionIds ? new Set([...liveSessionIds].map(String)) : null;
  return withFileLock(path.join(silkaConfigDir(), 'notes-migrate.lock'), () => {
    if (!fs.existsSync(legacy)) return { migrated: 0, discarded: 0 };
    const notes = readFile(legacy);
    const groups = new Map();
    let discarded = 0;
    for (const note of notes) {
      const sid = String(note.sessionId ?? '');
      const conflict = String(note.text ?? '').startsWith('Conflicto:');
      if (!sid || sid === 'manager' || conflict || (live && !live.has(sid))) {
        discarded += 1;
        continue;
      }
      if (!groups.has(sid)) groups.set(sid, []);
      groups.get(sid).push(note);
    }
    let migrated = 0;
    for (const [sid, batch] of groups) {
      const file = sessionFile(sid);
      withFileLock(sessionLock(file), () => {
        const existing = readFile(file);
        const seen = new Set(existing.map((note) => note.id));
        const merged = [...existing, ...batch.filter((note) => !seen.has(note.id))];
        migrated += merged.length - existing.length;
        writeFile(file, merged);
      });
    }
    fs.renameSync(legacy, `${legacy}.migrado`);
    return { migrated, discarded };
  });
}

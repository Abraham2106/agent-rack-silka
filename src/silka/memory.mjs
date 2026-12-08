// Minimum Silka memory (openspec: agent-memory). Lives in `.silka/decisions.jsonl`, the same
// record that already keeps decisions: the old rows (without `kind`) remain decisions.
// Rules: the entries are not deleted, marked (expired or replaced); the fact sheet proposals
// The results are pending until confirmed; only those in force with a range label are
// they inject into the charge of a task, within a size cap.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { withFileLock } from './lock.mjs';
import { originLabel } from './origin.mjs';

export const MEMORY_TYPES = ['decisión', 'aprendizaje', 'preferencia'];
export const MEMORY_STATUS = ['vigente', 'pendiente', 'vencida', 'reemplazada'];
export const MEMORY_BUDGET_BYTES = 2048;

// Already known project learning. `seedMemory` loads them once by workspace.
const KNOWN_LEARNINGS = [
  {
    key: 'soltar-junction-antes-de-borrar',
    type: 'aprendizaje',
    tags: ['src/silka/tasks/'],
    text: 'Before deleting a worktree on Windows, unlink its node_modules junction with '
      + '`cmd /c rmdir node_modules` (without /s), then verify that node_modules in the main checkout is intact.',
  },
  {
    key: 'un-solo-hub',
    type: 'aprendizaje',
    tags: ['src/silka/tasks/', 'src/silka/bridge.mjs'],
    text: 'Before launching tasks, check that exactly one hub is running and that its code is current: an MCP bridge '
      + 'from a previous session may still be running an older version.',
  },
];

function memoryDir(workspace) {
  return path.join(path.resolve(String(workspace)), '.silka');
}

function memoryFile(workspace) {
  return path.join(memoryDir(workspace), 'decisions.jsonl');
}

function oneLine(value, max = 88) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

function normTag(tag) {
  return String(tag ?? '').trim().replaceAll('\\', '/').replace(/^\.\//, '');
}

function normalizeTags(tags) {
  const list = Array.isArray(tags) ? tags : String(tags ?? '').split(/[,;\n]/);
  return [...new Set(list.map(normTag).filter(Boolean))];
}

function appendRow(workspace, row) {
  const dir = memoryDir(workspace);
  fs.mkdirSync(dir, { recursive: true });
  // Same lock that state.mjs uses for .silka/tasks.json and decisions.jsonl.
  withFileLock(path.join(dir, '.lock'), () => {
    fs.appendFileSync(memoryFile(workspace), `${JSON.stringify(row)}\n`);
  });
}

/** Raw rows of the file, with its stable id (old ones don't have it: their line is used). */
function readRaw(workspace) {
  let text;
  try {
    text = fs.readFileSync(memoryFile(workspace), 'utf8');
  } catch {
    return [];
  }
  const out = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (!line) return;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === 'object') out.push({ row, id: row.id ? String(row.id) : `l${index}` });
    } catch { /* corrupt line: is ignored, as before */ }
  });
  return out;
}

/** All memory entries with their current status (the marks are applied by id). */
export function readMemory(workspace) {
  const entries = [];
  const byId = new Map();
  for (const { row, id } of readRaw(workspace)) {
    if (row.op === 'mark') {
      const entry = byId.get(String(row.id));
      if (entry && MEMORY_STATUS.includes(row.status)) {
        entry.status = row.status;
        if (row.replacedBy) entry.replacedBy = String(row.replacedBy);
      }
      continue;
    }
    if (row.op) continue; // registration of failures or other internal rows
    const text = String(row.text ?? '').trim();
    if (!text) continue;
    const entry = {
      id,
      at: String(row.at || ''),
      author: String(row.author || 'tú'),
      sessionId: String(row.sessionId || ''),
      type: MEMORY_TYPES.includes(row.kind) ? row.kind : 'decisión',
      text,
      tags: Array.isArray(row.tags) ? normalizeTags(row.tags) : [],
      source: String(row.source || ''),
      status: MEMORY_STATUS.includes(row.status) ? row.status : 'vigente',
      replaces: row.replaces ? String(row.replaces) : '',
      causeKey: row.causeKey ? String(row.causeKey) : '',
    };
    entries.push(entry);
    byId.set(id, entry);
  }
  return entries;
}

/** Only current decisions: form that already uses the project status (state.mjs). */
export function readVigentDecisions(workspace) {
  return readMemory(workspace).filter((entry) => entry.status === 'vigente');
}

export function addMemory(workspace, {
  type = 'decisión', text, tags = [], author = 'tú', sessionId = '', source = '', status = 'vigente', replaces = '', causeKey = '',
} = {}) {
  if (!MEMORY_TYPES.includes(type)) {
    throw new Error(`Invalid memory type: ${type}. Use ${MEMORY_TYPES.join(', ')}.`);
  }
  const clean = String(text ?? '').trim();
  if (!clean) throw new Error('The memory input is empty.');
  const row = {
    id: crypto.randomUUID().slice(0, 8),
    at: new Date().toISOString(),
    author: originLabel(author || 'tú'),
    sessionId: String(sessionId || ''),
    kind: type,
    text: clean,
    tags: normalizeTags(tags),
    source: String(source || ''),
    status,
  };
  if (replaces) row.replaces = String(replaces);
  if (causeKey) row.causeKey = String(causeKey);
  appendRow(workspace, row);
  const { kind, ...rest } = row;
  return { ...rest, type: kind };
}

/** Mark an entry (defeated or replaced); the original row is not touched. */
export function setMemoryStatus(workspace, id, status, { by = 'tú', replacedBy = '' } = {}) {
  if (!MEMORY_STATUS.includes(status)) throw new Error(`Invalid memory status: ${status}.`);
  const entry = readMemory(workspace).find((item) => item.id === String(id));
  if (!entry) throw new Error(`Memory entry not found: ${id}`);
  if (entry.status === status) return entry;
  const mark = { op: 'mark', id: entry.id, status, at: new Date().toISOString(), author: originLabel(by || 'tú') };
  if (replacedBy) mark.replacedBy = String(replacedBy);
  appendRow(workspace, mark);
  return { ...entry, status, replacedBy: replacedBy || entry.replacedBy };
}

/** A pending proposal is in effect: only the human or the manager confirms it. */
export function confirmMemory(workspace, id, { by = 'tú' } = {}) {
  const entry = readMemory(workspace).find((item) => item.id === String(id));
  if (!entry) throw new Error(`Memory entry not found: ${id}`);
  if (entry.status !== 'pendiente') throw new Error(`The entry ${id} is not pending (status: ${entry.status}).`);
  return setMemoryStatus(workspace, id, 'vigente', { by });
}

export function expireMemory(workspace, id, { by = 'tú' } = {}) {
  return setMemoryStatus(workspace, id, 'vencida', { by });
}

/** It replaces one entry: the new one is in effect and the old one is marked as replaced. */
export function replaceMemory(workspace, id, text, { by = 'tú' } = {}) {
  const old = readMemory(workspace).find((item) => item.id === String(id));
  if (!old) throw new Error(`Memory entry not found: ${id}`);
  const row = addMemory(workspace, {
    type: old.type, text, tags: old.tags, author: by, source: old.source, replaces: old.id,
  });
  setMemoryStatus(workspace, old.id, 'reemplazada', { by, replacedBy: row.id });
  return row;
}

/** Weight of a label against the scope of the task; 0 if not applied. */
function tagScore(tag, scope) {
  if (tag === '*') return 0.5;
  const t = normTag(tag).toLowerCase().replace(/\/$/, '');
  const s = normTag(scope).toLowerCase().replace(/\/$/, '');
  if (!t || !s) return 0;
  if (s === t || s.startsWith(`${t}/`) || t.startsWith(`${s}/`)) return 1 + Math.min(t.length, 200) / 1000;
  return 0;
}

export function relevanceScore(tags, scopes) {
  let best = 0;
  for (const tag of tags || []) {
    for (const scope of scopes || []) best = Math.max(best, tagScore(tag, scope));
  }
  return best;
}

/**
 * Entry into force for a range, by relevance and then by date.
 * (default 2 KB) is left in `rest` and is quoted by reference, not as text.
 */
export function selectMemory(workspace, scope = [], { budget = MEMORY_BUDGET_BYTES } = {}) {
  return selectByScope(readVigentDecisions(workspace), scope, {
    budget,
    lineOf: (entry) => `- [${entry.type}] ${oneLine(entry.text, 600)}\n`,
  });
}

/**
 * Selected by range, shared with role-skills (src/silka/skills.mjs). `entries` carry
 * `tags` and `at`; `lineOf` gives the text that occupies each input within the cap. Returns the ones that fit.
 * (`picked`) y el resto (`rest`), by relevance and then by descending date.
 */
export function selectByScope(entries, scope = [], { budget = MEMORY_BUDGET_BYTES, lineOf } = {}) {
  const scopes = [scope].flat().map(String).filter(Boolean);
  const ranked = entries
    .map((entry) => ({ entry, score: relevanceScore(entry.tags, scopes) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => (b.score - a.score) || String(b.entry.at || '').localeCompare(String(a.entry.at || '')));
  const picked = [];
  const rest = [];
  let used = 0;
  for (const { entry } of ranked) {
    const bytes = Buffer.byteLength(lineOf(entry), 'utf8');
    if (used + bytes <= budget) {
      picked.push(entry);
      used += bytes;
    } else {
      rest.push(entry);
    }
  }
  return { picked, rest };
}

/** Block that previews the task of a task. Empty if there is nothing relevant. */
export function memoryPrefix(workspace, scope = []) {
  let selected;
  try {
    selected = selectMemory(workspace, scope);
  } catch {
    return ''; // memory should never prevent you from launching a task
  }
  if (!selected.picked.length && !selected.rest.length) return '';
  const scopeLabel = [scope].flat().filter(Boolean).join(', ') || '.';
  const lines = ['Project memory (Silka), active for this scope:'];
  for (const entry of selected.picked) lines.push(`- [${entry.type}] ${oneLine(entry.text, 600)}`);
  if (selected.rest.length) {
    lines.push(`Additional entries beyond the context limit (${selected.rest.length}): .silka/decisions.jsonl `
      + `(silka memory ls --scope ${scopeLabel}).`);
  }
  return `${lines.join('\n')}\n\n`;
}

function causeKeyOf(reason) {
  return String(reason ?? '').toLowerCase()
    .replace(/[a-z]:[\\/][^\s'"]*/g, '<ruta>')
    .replace(/\b[0-9a-f]{7,}\b/g, '<id>')
    .replace(/\d+/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
}

/**
 * It records the failure of a tab. If another task has already failed for the same cause, it proposes a learning
 * PURSUANT: do not inject until the human or manager confirms it.
 */
export function recordFailure(workspace, { taskId, scope = [], reason = '' }) {
  const key = causeKeyOf(reason);
  if (!key) return null;
  const rows = readRaw(workspace);
  const prior = rows.filter(({ row }) => row.op === 'fallo' && row.causeKey === key && row.taskId !== taskId);
  appendRow(workspace, { op: 'fallo', at: new Date().toISOString(), taskId: String(taskId), causeKey: key });
  if (!prior.length) return null;
  const already = readMemory(workspace).some((entry) => entry.causeKey === key
    && (entry.status === 'pendiente' || entry.status === 'vigente'));
  if (already) return null;
  return addMemory(workspace, {
    type: 'aprendizaje',
    text: `Repeated failure in ${prior.length + 1} tasks: ${oneLine(reason, 160)}. Review that cause before repeating the order.`,
    tags: normalizeTags(scope),
    author: 'silka',
    source: `ficha:${taskId}`,
    status: 'pendiente',
    causeKey: key,
  });
}

/** Just like recordFailure, but never launches: a memory failure should not stop the manager. */
export function noteTaskFailure(workspace, task, reason) {
  try {
    return recordFailure(workspace, { taskId: task.id, scope: task.scope, reason });
  } catch {
    return null;
  }
}

/** Load the learned ones known only once by workspace (idempotent). */
export function seedMemory(workspace) {
  const have = new Set(readRaw(workspace).map(({ row }) => row.source).filter(Boolean));
  const added = [];
  for (const seed of KNOWN_LEARNINGS) {
    const source = `semilla:${seed.key}`;
    if (have.has(source)) continue;
    added.push(addMemory(workspace, { type: seed.type, text: seed.text, tags: seed.tags, author: 'silka', source }));
  }
  return added;
}

function parseFlags(args) {
  const flags = { tag: [] };
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (name === 'all') {
      flags.all = true;
      continue;
    }
    const value = args[i + 1];
    i += 1;
    if (name === 'tag') flags.tag.push(value);
    else flags[name] = value;
  }
  return { flags, positional };
}

function formatRow(entry) {
  return [entry.id, entry.status, entry.type, entry.tags.join(',') || '-', oneLine(entry.text, 120)].join('\t');
}

/** Listing entries: by default in force and pending; with `all`, also defeated and replaced. */
export function listMemory(workspace, { all = false, scope = '' } = {}) {
  let entries = readMemory(workspace).filter((entry) => all || entry.status === 'vigente' || entry.status === 'pendiente');
  if (scope) entries = entries.filter((entry) => relevanceScore(entry.tags, [scope]) > 0);
  return entries;
}

/** silka memory add|ls|confirm|expire|replace (ver openspec/changes/agent-memory). */
export function memoryCommand(argv, cwd = process.cwd()) {
  const [sub, ...rest] = argv;
  const { flags, positional } = parseFlags(rest);
  const ws = flags.workspace || cwd;
  if (sub === 'add') {
    const [type, ...words] = positional;
    const row = addMemory(ws, { type, text: words.join(' '), tags: flags.tag, author: flags.by || 'tú' });
    console.log(`Saved memory ${row.id} (${row.type})`);
    return row;
  }
  if (sub === 'ls') {
    const entries = listMemory(ws, { all: Boolean(flags.all), scope: flags.scope || '' });
    if (!entries.length) console.log('No memory entries');
    for (const entry of entries) console.log(formatRow(entry));
    return entries;
  }
  if (sub === 'confirm') {
    const row = confirmMemory(ws, positional[0], { by: flags.by || 'tú' });
    console.log(`Confirmed memory ${row.id} (active)`);
    return row;
  }
  if (sub === 'expire') {
    const row = expireMemory(ws, positional[0], { by: flags.by || 'tú' });
    console.log(`Expired memory ${row.id}`);
    return row;
  }
  if (sub === 'replace') {
    const [id, ...words] = positional;
    const row = replaceMemory(ws, id, words.join(' '), { by: flags.by || 'tú' });
    console.log(`Replaced memory ${id} with ${row.id}`);
    return row;
  }
  throw new Error('Usage: silka memory add <decisión|aprendizaje|preferencia> "<text>" [--tag path]... | ls [--all] [--scope path] | confirm <id> | expire <id> | replace <id> "<text>"');
}

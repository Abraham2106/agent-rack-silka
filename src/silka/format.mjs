/**
 * @typedef {{ sessionId: string, agentId?: string, status?: string, createdAt?: string, finishedAt?: string, summary?: string, workspace?: string }} FormatSession
 * @typedef {{ type?: string, toolName?: string, content?: unknown, input?: unknown }} FormatEvent
 * @typedef {{ from?: unknown, depth?: unknown, parentSessionId?: string }} FormatOrigin
 * @typedef {{ steeredFrom?: string }} FormatMeta
 * @typedef {{ kind?: string, path?: string, file?: string }} FormatChange
 * @typedef {{ type?: string, changes?: FormatChange[], command?: string, text?: string, query?: unknown }} FormatItem
 */

/**
 * @param {unknown} [sessionId]
 * @returns {string}
 */
export function shortId(sessionId) {
  return String(sessionId ?? '').slice(0, 8);
}

/**
 * @param {unknown} value
 * @param {number} width
 * @returns {string}
 */
export function pad(value, width) {
  const text = String(value ?? '');
  // Siempre deja al menos un espacio entre columnas.
  return text.length >= width ? `${text.slice(0, width - 2)}… ` : text.padEnd(width);
}

/**
 * @param {unknown} text
 * @returns {string}
 */
export function promptPreview(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, 50);
}

/**
 * @param {unknown} text
 * @param {number} width
 * @returns {string}
 */
export function clip(text, width) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (width <= 0) return '';
  if (clean.length <= width) return clean;
  if (width === 1) return '…';
  return `${clean.slice(0, width - 1)}…`;
}

/**
 * @param {unknown} status
 * @returns {boolean}
 */
export function isBusy(status) {
  return status === 'running' || status === 'cancelling';
}

/**
 * @param {FormatSession | null | undefined} session
 * @param {number} [now]
 * @returns {string}
 */
export function formatDuration(session, now = Date.now()) {
  const start = Date.parse(session?.createdAt ?? '');
  if (!Number.isFinite(start)) return '—';
  const finished = Date.parse(session?.finishedAt ?? '');
  const end = !isBusy(session?.status) && Number.isFinite(finished) ? finished : now;
  let seconds = Math.max(0, Math.floor((end - start) / 1000));
  const hours = Math.floor(seconds / 3600);
  seconds -= hours * 3600;
  const minutes = Math.floor(seconds / 60);
  seconds -= minutes * 60;
  if (hours > 0) return `${hours}h${String(minutes).padStart(2, '0')}m`;
  if (minutes > 0) return `${minutes}m${String(seconds).padStart(2, '0')}s`;
  return `${seconds}s`;
}

/**
 * @param {FormatEvent | null | undefined} event
 * @returns {string}
 */
export function formatEvent(event) {
  const lines = activityFromEvent(event);
  if (lines.length) return lines.join(' ');
  const label = event?.toolName ? `${event.type}:${event.toolName}` : (event?.type || 'log');
  return `[${label}]`;
}

/**
 * @param {unknown} value
 * @param {number} [max]
 * @returns {string}
 */
function oneLine(value, max = 88) {
  return clip(String(value ?? '').replace(/\s+/g, ' ').trim(), max);
}

/**
 * @param {unknown} input
 * @returns {string}
 */
function commandText(input) {
  if (typeof input === 'string') return input;
  if (input && typeof input === 'object') {
    const obj = /** @type {{ command?: string, cmd?: string }} */ (input);
    return obj.command || obj.cmd || '';
  }
  return '';
}

/**
 * @param {unknown} input
 * @returns {string}
 */
function fileText(input) {
  if (!input || typeof input !== 'object') return '';
  const obj = /** @type {{ path?: string, filePath?: string, file_path?: string, target_file?: string, file?: string }} */ (input);
  return obj.path || obj.filePath || obj.file_path || obj.target_file || obj.file || '';
}

/**
 * @param {unknown} name
 * @returns {string}
 */
function verbFor(name) {
  const low = String(name || '').toLowerCase();
  if (/shell|bash|command/.test(low)) return '$';
  if (/edit|patch|strreplace|apply/.test(low)) return 'edit';
  if (/write|create/.test(low)) return 'write';
  if (/delete|remove/.test(low)) return 'delete';
  if (/read|view|cat/.test(low)) return 'read';
  return low || 'tool';
}

/**
 * @param {FormatItem | null | undefined} item
 * @returns {string[]}
 */
function linesFromItem(item) {
  if (!item || typeof item !== 'object') return [];
  if (item.type === 'file_change' && Array.isArray(item.changes)) {
    return item.changes.map((change) => {
      const kind = change?.kind === 'delete' ? 'delete' : change?.kind === 'add' ? 'write' : 'edit';
      const file = change?.path || change?.file || '';
      return file ? `→ ${kind} ${file}` : '';
    }).filter(Boolean);
  }
  if (item.type === 'command_execution' && item.command) return [`→ $ ${oneLine(item.command)}`];
  if (item.type === 'agent_message' && item.text) return [`✎ ${oneLine(item.text, 80)}`];
  if (item.type === 'web_search') return [`→ search ${oneLine(item.query || '', 70)}`];
  if (item.type === 'reasoning') return [];
  return [];
}

/**
 * One short line per step. Raw Codex JSON is not shown.
 * @param {FormatEvent | null | undefined} event
 * @returns {string[]}
 */
export function activityFromEvent(event) {
  if (!event || typeof event !== 'object') return [];
  if (event.type === 'status') {
    return String(event.content ?? '').split(/\n/).map((line) => line.trim()).filter(Boolean).flatMap((line) => {
      if (line.startsWith('→') || line.startsWith('✎') || line.startsWith('✗')) return [oneLine(line, 120)];
      if (line.startsWith('{') || line.startsWith('[')) return [];
      return [oneLine(line, 100)];
    });
  }
  if (event.type === 'tool_call') {
    const command = commandText(event.input);
    const file = fileText(event.input);
    const name = event.toolName || '';
    if (command || verbFor(name) === '$') return command ? [`→ $ ${oneLine(command)}`] : [];
    if (file) return [`→ ${verbFor(name)} ${oneLine(file)}`];
    if (name && name !== 'unknown_tool') return [`→ ${name}`];
    return [];
  }
  if (event.type === 'tool_result') return [];
  if (event.type === 'error') {
    const text = oneLine(event.content, 80);
    return text ? [`✗ ${text}`] : [];
  }
  if (event.type === 'text') {
    const raw = String(event.content ?? '').trim();
    if (!raw) return [];
    if (raw.startsWith('{') || raw.startsWith('[')) {
      try { return linesFromItem(JSON.parse(raw)); } catch { return []; }
    }
    if (raw.startsWith('→') || raw.startsWith('✎') || raw.startsWith('✗')) return [oneLine(raw, 120)];
    return [`✎ ${oneLine(raw, 80)}`];
  }
  return [];
}

/**
 * @param {string} prev
 * @param {string} next
 * @returns {boolean}
 */
function continuesCut(prev, next) {
  const size = prev.length;
  if (size < 64 || size > 73) return false;
  if (/[.!?…\s]$/.test(prev)) return false;
  return /[\p{L}\p{N}]$/u.test(prev) && /^[\p{L}\p{N}]/u.test(next);
}

/**
 * Unite fragments, cut in half a word to the end of that blast.
 * @param {string[]} lines
 * @returns {string[]}
 */
export function groupActivity(lines) {
  /** @type {string[]} */
  const out = [];
  let buf = '';
  let last = '';
  let open = false;
  const flush = () => {
    const text = buf.replace(/\s+/g, ' ').trim();
    buf = '';
    last = '';
    open = false;
    if (text) out.push(`✎ ${text}`);
  };
  for (const line of lines) {
    if (!line.startsWith('✎ ')) {
      flush();
      if (line && line !== out.at(-1)) out.push(line);
      continue;
    }
    const part = line.slice(2).trim();
    if (!part) continue;
    if (!buf) buf = part;
    else if (open) buf += (continuesCut(last, part) ? '' : ' ') + part;
    else {
      flush();
      buf = part;
    }
    last = part;
    open = part.length >= 64 && part.length <= 73 && !/[.!?…]$/.test(part);
  }
  flush();
  return out;
}

/**
 * @param {(FormatEvent | null | undefined)[] | null | undefined} events
 * @returns {string[]}
 */
export function activityFromEvents(events) {
  /** @type {string[]} */
  const lines = [];
  for (const event of events || []) {
    for (const line of activityFromEvent(event)) {
      if (line && line !== lines.at(-1)) lines.push(line);
    }
  }
  return groupActivity(lines);
}

/**
 * @param {unknown} agentId
 * @param {unknown} from
 * @returns {boolean}
 */
function sameAgent(agentId, from) {
  const agent = String(agentId || '').toLowerCase();
  const source = String(from || '').toLowerCase();
  if (!agent || !source || source === 'tú') return false;
  return agent === source || source.includes(agent) || agent.includes(source);
}

/**
 * @param {FormatOrigin | null | undefined} origin
 * @returns {string}
 */
export function originLabel(origin) {
  const from = origin?.from;
  return from ? String(from) : 'tú';
}

/**
 * It lists the sessions with the child sessions under their parent, when the origin or the steer allows it.
 * @param {FormatSession[]} sessions
 * @param {Record<string, FormatOrigin>} [origins]
 * @param {Record<string, FormatMeta>} [meta]
 * @returns {{ session: FormatSession, depth: number }[]}
 */
export function nestSessions(sessions, origins = {}, meta = {}) {
  const list = Array.isArray(sessions) ? sessions : [];
  const byId = new Map(list.map((session) => [session.sessionId, session]));
  /** @type {Map<string, string>} */
  const parentOf = new Map();
  for (const session of list) {
    const linked = origins[session.sessionId]?.parentSessionId;
    if (linked && byId.has(linked) && linked !== session.sessionId) {
      parentOf.set(session.sessionId, linked);
      continue;
    }
    const steered = meta[session.sessionId]?.steeredFrom;
    if (steered && byId.has(steered) && steered !== session.sessionId) {
      parentOf.set(session.sessionId, steered);
      continue;
    }
    const origin = origins[session.sessionId];
    const depth = Number(origin?.depth);
    if (!origin || !Number.isFinite(depth) || depth <= 0) continue;
    const created = Date.parse(session.createdAt ?? '');
    const parent = list
      .filter((other) => {
        if (other.sessionId === session.sessionId) return false;
        if (Number(origins[other.sessionId]?.depth ?? 0) !== depth - 1) return false;
        if (!sameAgent(other.agentId, origin.from)) return false;
        const otherAt = Date.parse(other.createdAt ?? '');
        return !Number.isFinite(created) || !Number.isFinite(otherAt) || otherAt <= created;
      })
      .sort((a, b) => Date.parse(b.createdAt ?? '') - Date.parse(a.createdAt ?? ''))[0];
    if (parent) parentOf.set(session.sessionId, parent.sessionId);
  }
  /** @type {Map<string, string[]>} */
  const children = new Map();
  for (const [id, parent] of parentOf) {
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)?.push(id);
  }
  const newest = [...list].sort((a, b) => Date.parse(b.createdAt ?? '') - Date.parse(a.createdAt ?? ''));
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {{ session: FormatSession, depth: number }[]} */
  const out = [];
  /**
   * @param {FormatSession | null | undefined} session
   * @param {number} depth
   * @param {Set<string>} stack
   * @returns {void}
   */
  const walk = (session, depth, stack) => {
    if (!session || seen.has(session.sessionId) || stack.has(session.sessionId)) return;
    seen.add(session.sessionId);
    stack.add(session.sessionId);
    out.push({ session, depth });
    const kids = (children.get(session.sessionId) || [])
      .map((id) => byId.get(id))
      .filter(Boolean)
      .sort((a, b) => Date.parse(a?.createdAt ?? '') - Date.parse(b?.createdAt ?? ''));
    for (const kid of kids) walk(kid, depth + 1, stack);
    stack.delete(session.sessionId);
  };
  for (const session of newest) {
    if (!parentOf.has(session.sessionId)) walk(session, 0, new Set());
  }
  for (const session of newest) walk(session, 0, new Set());
  return out;
}

/**
 * @param {unknown} status
 * @returns {string}
 */
export function statusColor(status) {
  if (status === 'running' || status === 'cancelling') return 'yellow';
  if (status === 'completed') return 'green';
  if (status === 'failed') return 'red';
  return 'gray';
}

/**
 * @param {unknown} status
 * @returns {string}
 */
export function statusIcon(status) {
  if (status === 'running') return '▶';
  if (status === 'cancelling') return '◐';
  if (status === 'completed') return '●';
  if (status === 'failed') return '✗';
  if (status === 'cancelled') return '○';
  return '·';
}

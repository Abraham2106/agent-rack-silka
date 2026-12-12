import { groupActivity } from '../format.mjs';

/** @typedef {{type?: string, content?: unknown, metadata?: {type?: unknown, [key: string]: unknown} | null, [key: string]: unknown}} AgentEvent */
/** @typedef {{turnCount?: number, [key: string]: unknown}} WaitCardInput */

/**
 * @param {unknown} text
 * @returns {string}
 */
function cleanInline(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * @param {unknown} prev
 * @param {unknown} next
 * @returns {boolean}
 */
function continuesFragment(prev, next) {
  const p = String(prev).trim();
  const n = String(next).trim();
  if (!p || !n) return false;
  if (/[.!?…\s]$/.test(p)) return false;
  const tail = p.match(/[\p{L}\p{N}]+$/u)?.[0] ?? '';
  return tail.length > 0 && tail.length <= 3 && /^[\p{L}\p{N}]/u.test(n);
}

/** Unite bursts of the sim stderr (Cursor deltas). */
/**
 * @param {unknown[]} parts
 * @returns {string[]}
 */
export function mergePencilParts(parts) {
  /** @type {string[]} */
  const out = [];
  let buf = '';
  let last = '';
  const flush = () => {
    const text = buf.replace(/\s+/g, ' ').trim();
    buf = '';
    last = '';
    if (text) out.push(text);
  };
  for (const part of parts) {
    const piece = String(part ?? '').trim();
    if (!piece) continue;
    if (!buf) buf = piece;
    else if (continuesFragment(last, piece)) buf += piece;
    else {
      flush();
      buf = piece;
    }
    last = piece;
  }
  flush();
  return out;
}

/** End of turn at the hub buffer (shim → claude_stream_json). */
/**
 * @param {AgentEvent | null | undefined} event
 * @returns {boolean}
 */
export function isTurnResultEvent(event) {
  if (!event || event.type !== 'text') return false;
  const kind = String(event.metadata?.type || '');
  if (kind === 'result' || kind === 'summary') return true;
  const raw = String(event.content || '').trim();
  if (!raw.startsWith('{')) return false;
  try {
    const data = JSON.parse(raw);
    return data?.type === 'result' || data?.type === 'summary';
  } catch {
    return false;
  }
}

/** Events of the `turnCount` (the most recent if already completed or still in progress). */
/**
 * @param {AgentEvent[]} events
 * @param {number | undefined} turnCount
 * @returns {AgentEvent[]}
 */
export function eventsForTurn(events, turnCount) {
  const list = Array.isArray(events) ? events : [];
  const turn = Math.max(1, Number(turnCount) || 1);
  if (turn <= 1) return list;
  /** @type {number[]} */
  const ends = [];
  for (let i = 0; i < list.length; i++) {
    if (isTurnResultEvent(list[i])) ends.push(i);
  }
  if (ends.length >= turn - 1) return list.slice((ends[turn - 2] ?? -1) + 1);
  if (ends.length > 0) return list.slice((ends[ends.length - 1] ?? -1) + 1);
  return list;
}

/**
 * @param {unknown} content
 * @returns {string[]}
 */
function pencilLinesFromStatus(content) {
  return String(content ?? '')
    .split(/\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('✎ '));
}

/**
 * @param {AgentEvent[]} events
 * @returns {string}
 */
function textFromAgentEvents(events) {
  /** @type {string[]} */
  const textBlocks = [];
  /** @type {string[]} */
  const pencils = [];
  for (const event of events) {
    if (event?.type === 'text') {
      const kind = String(event.metadata?.type || '');
      const body = cleanInline(event.content);
      if (!body) continue;
      if (kind === 'result' || kind === 'summary') {
        textBlocks.push(body);
        continue;
      }
      if (body.startsWith('{') || body.startsWith('[')) {
        try {
          const data = JSON.parse(body);
          if (data?.type === 'result' || data?.type === 'summary') {
            const msg = cleanInline(data.result ?? data.text ?? '');
            if (msg) textBlocks.push(msg);
            continue;
          }
        } catch { /* is not JSON protocol */ }
      }
      if (!/^→\s|^✗\s|^Tool Call:/i.test(body)) textBlocks.push(body);
    } else if (event?.type === 'status') {
      for (const line of pencilLinesFromStatus(event.content)) {
        const part = line.slice(2).trim();
        if (part) pencils.push(part);
      }
    }
  }
  const fromPencil = mergePencilParts(pencils);
  const merged = groupActivity([
    ...fromPencil,
    ...textBlocks.filter((b) => !fromPencil.includes(b)),
  ].map((b) => `✎ ${b}`)).map((line) => line.slice(2).trim());
  return merged.filter(Boolean).join('\n\n').trim();
}

/**
 * @param {AgentEvent[]} events — full page or tail from agent_session_logs
 * @param {number} [turnCount]
 * @returns {{lastMessage: string, noText: boolean}}
 */
export function lastAgentMessageFromEvents(events, turnCount = 1) {
  const turnEvents = eventsForTurn(events, turnCount);
  const fromResult = [...turnEvents].reverse().find((ev) => isTurnResultEvent(ev));
  if (fromResult) {
    const direct = cleanInline(fromResult.content);
    if (direct) return { lastMessage: direct, noText: false };
  }
  const merged = textFromAgentEvents(turnEvents);
  if (merged) return { lastMessage: merged, noText: false };
  return { lastMessage: '', noText: true };
}

/** Add lastMessage, noText and turn to the session card (wait / waitAll). */
/**
 * @param {WaitCardInput} card
 * @param {AgentEvent[]} events
 * @returns {Record<string, unknown> & {turn: number, lastMessage: string, noText: boolean}}
 */
export function enrichWaitCard(card, events) {
  const turn = Math.max(1, Number(card?.turnCount) || 1);
  const { lastMessage, noText } = lastAgentMessageFromEvents(events, turn);
  return {
    ...card,
    turn,
    lastMessage,
    noText,
  };
}

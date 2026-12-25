#!/usr/bin/env node
// @ts-check
// agent-shim: puente entre agent-rack y los CLIs de Codex, OpenCode y Cursor.
//
//   node agent-shim.mjs codex exec --json ... <prompt>        -> passthrough a `codex`
//   node agent-shim.mjs opencode [--model m] [--resume id] [--permission-mode m] <prompt>
//   node agent-shim.mjs cursor   [--model m] [--resume id] [--permission-mode m] <prompt>
//
// OpenCode and Cursor are translated into JSON protocol of Claude Code (transport)
// `claude_stream_json` by agent-rack). stdout is one line when the
// CLI says its conversation and a final one:
//   {"type":"assistant","session_id":"...","content":[]}
//   {"type":"result","is_error":bool,"result":"...","session_id":"..."}
// Each step is written at the moment in stderr, in a short line (`→ read a.ts`,
// `→ $ npm test`, `✎ texto`). agent-rack save that stderr as an event
// and don't put it in the summary.
//
// Why there is:
//  - In Windows, execa (within agent-rack) rejects multiline prompts when the CLI is
//    a .cm.Here we solve the real binary (.exe or .js) and we launch it without shell, so the
//    prompt comes intact even if it has line jumps, quotes, &,%, etc.
//  - agent-rack no trae transporte para Cursor, and their PTY transport for OpenCode
//    returns raw text with terminal noise.
//
// Variables opcionales: CODEX_BIN, OPENCODE_BIN, CURSOR_AGENT_BIN (ruta al binario/JS),
// OPENCODE_DEFAULT_MODEL, SILKA_OPENCODE_QUIET_MS (how long a finished OpenCode turn waits for what its agent left in the background), AGENT_SHIM_NO_LOG=1, SILKA_CODEX_ESCALATION=0 (no Codex turn may ask to leave its sandbox).

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  clearInterrupt,
  codexToolPhase,
  createToolGate,
  cursorToolPhase,
  holdForCurrentTool,
  interruptPath,
  opencodeToolPhase,
  readInterrupt,
  writeSessionTurnLink,
} from '../src/silka/interrupt.mjs';
import { readSilkaMark } from '../src/silka/mark.mjs';
import { silkaConfigDir } from '../src/silka/paths.mjs';
import { signalProcessTree, trackDescendants, killTracked } from '../src/silka/proc.mjs';
import { redactSecrets } from '../src/silka/redact.mjs';
import { beginTurn, finishTurn, oneLine } from '../src/silka/state.mjs';
import { createTurnLog } from '../src/silka/transcript.mjs';
import { noteModelError } from '../src/silka/models.mjs';
import { agentEnv } from '../src/silka/hub-config.mjs';
import { taskIdFromWorktree } from '../src/silka/containment.mjs';

export { redactSecrets };

export { readSilkaMark };

const IS_WIN = process.platform === 'win32';
// Bounds error diagnostics only; successful final results are returned complete.
const RESULT_LIMIT = 2000;
// The shim does not know the hub session id, so the note names the real
// retrieval tool without inventing an id; bridge surfaces sessionId on sync.
const RESULT_NOTE = '…(recortado; ver agent_session_logs)';
// Typed incomplete: no text after the last tool call means the turn produced
// no deliverable text. The finish preserves the worker's last progress text
// verbatim after this marker with the tool-call count, so evidence survives
// (the engine drops extra shim fields from the sync summary, so the durable
// signal rides in the result text plus is_error). is_error is set only when
// no tool call is counted — nothing demonstrably ran; with tools run, a
// deliverable may exist in the worktree and the caller decides.
export const INCOMPLETE_NO_FINAL_RESULT = 'Worker ended without a final answer after its last tool call.';

/**
 * @typedef {{[key: string]: string | undefined}} ShimOpts
 * @typedef {{opts: ShimOpts, positionals: string[], prompt: string}} ParsedShimArgs
 * @typedef {{[key: string]: unknown}} LooseObject
 * @typedef {{type?: string, command?: string, cmd?: string, server?: string, mcp?: string, tool?: string, name?: string, tool_name?: string, changes?: Array<{path?: string}>, query?: string, id?: string, call_id?: string, text?: string, [key: string]: unknown}} CodexItem
 * @typedef {{type?: string, item?: CodexItem, thread_id?: string, message?: string, [key: string]: unknown}} CodexEvent
 * @typedef {{keep: boolean, step: string, final?: boolean}} CodexClassification
 * @typedef {{seq: number, lastToolSeq: number, lastTextSeq: number, seenToolIds: Set<string>, toolCalls: number, heldSeq: number, heldText: string}} CodexSequenceState
 * @typedef {{calls: Set<string> | string[], seenCallIds: Set<string>, toolCallCount: number, texts: string[], errors: string[], session_id: string | undefined, result: string | undefined, is_error: boolean, acc: string, at: number, last: string, seq: number, lastTextSeq: number, lastToolSeq: number, finalTextFrom?: number, finalAccFrom?: number, refused?: string, model?: string}} ShimState
 * @typedef {{cmd: string, pre: string[]}} Launcher
 * @typedef {{prompt: string, turnId: string, author: string, userText: string}} TurnAttachment
 * @typedef {{turnId?: string, author?: string, userText?: string}} TurnLike
 * @typedef {{kind: string, cmd: string, args: string[], stdinText?: string, env?: Record<string, string>, turnId?: string, author?: string, userText?: string, promptText?: string, model?: string}} TranslatedSpec
 * @typedef {{kind?: string, cmd: string, args?: string[], promptText?: string}} LogSpec
 * @typedef {{is_error: boolean, result: string, session_id: string | undefined}} FinishOutcome
 * @typedef {{incomplete: boolean, isError: boolean, toolCalls: number, text: string}} CodexFinalOutcomeResult
 * @typedef {{type?: string, text?: string, id?: string, callID?: string, callId?: string, tool?: string, name?: string, state?: {status?: string, input?: unknown, error?: unknown}, input?: unknown, [key: string]: unknown}} OpencodePart
 * @typedef {{type?: string, sessionID?: string, session_id?: string, chatId?: string, part?: OpencodePart, result?: string, text?: string, is_error?: boolean, subtype?: string, call_id?: string, callId?: string, tool_call_id?: string, tool_call?: unknown, name?: string, input?: unknown, args?: unknown, message?: {content?: unknown, [key: string]: unknown}, content?: unknown, delta?: unknown, error?: unknown, data?: {message?: unknown, [key: string]: unknown}, [key: string]: unknown}} StreamEvent
 * @typedef {ReturnType<typeof createToolGate>} ToolGate
 * @typedef {ReturnType<typeof trackDescendants>} DescendantTracker
 * @typedef {import('node:child_process').ChildProcess} ShimChildProcess
 * @typedef {{tool: (info: {name: string, target: string, detail: string, line: string}) => void, agent: (text: string) => void, conversation: (kind: string, id: string) => void, interrupt: (text: string) => void, finish: (text: string) => Promise<string>}} TurnLog
 */

// ---- parseo de args estilo Claude Code --------------------------------------
const VALUE_FLAGS = new Set(['--model', '--resume', '--permission-mode', '--output-format']);

/**
 * @param {string[] | null | undefined} [argv]
 * @returns {ParsedShimArgs}
 */
export function parseShimArgs(argv) {
  /** @type {ShimOpts} */
  const opts = {};
  /** @type {string[]} */
  const positionals = [];
  const list = argv || [];
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a === undefined) continue;
    if (VALUE_FLAGS.has(a)) { opts[a.slice(2)] = list[++i]; continue; }
    const eq = a.match(/^--(model|resume|permission-mode|output-format)=(.*)$/s);
    if (eq && eq[1] !== undefined) { opts[eq[1]] = eq[2]; continue; }
    positionals.push(a);
  }
  return { opts, positionals, prompt: positionals.at(-1) ?? '' };
}

/** @type {ShimOpts} */
let opts = {};
let prompt = '';
/** @type {string | undefined} */
let target = '';
let userStop = false;

/**
 * The waiting that uses the interruption channel: release the tool, with a cap.
 * @param {ToolGate} gate
 * @param {number} [timeoutMs]
 * @returns {Promise<string>}
 */
export function waitOutTool(gate, timeoutMs) {
  return holdForCurrentTool(gate, timeoutMs);
}

/**
 * @param {string} agent
 * @param {string} rawPrompt
 * @returns {Record<string, string>}
 */
function silkaChildEnv(agent, rawPrompt) {
  const mark = readSilkaMark(rawPrompt);
  const base = mark.depth == null ? Number(process.env.SILKA_DEPTH || 0) : mark.depth;
  const depth = Number.isFinite(base) ? base + 1 : 1;
  // OpenCode works in PWD, not in its real folder. A hub started from a shell passes on the shell's.
  // SEC-16: The agent bridge knows what task it is for the work folder (empty = not task).
  return { PWD: process.cwd(), SILKA_DEPTH: String(depth), SILKA_AGENT: agent, SILKA_TASK_ID: taskIdFromWorktree(process.cwd()) };
}

/**
 * @param {string} agent
 * @param {string} rawPrompt
 * @returns {TurnAttachment}
 */
function attachTurn(agent, rawPrompt) {
  const mark = readSilkaMark(rawPrompt);
  const trusted = mark.depth != null;
  try {
    const turn = beginTurn({
      workspace: process.cwd(),
      agent,
      from: trusted ? (mark.from || 'tú') : (process.env.SILKA_AGENT || 'tú'),
      prompt: mark.prompt,
    });
    return {
      prompt: turn.prompt,
      turnId: turn.id,
      author: trusted ? (mark.from || 'tú') : (process.env.SILKA_AGENT || 'tú'),
      userText: mark.prompt,
    };
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

/**
 * @param {string | undefined} turnId
 * @param {string} status
 * @param {unknown} summary
 * @returns {void}
 */
function closeTurn(turnId, status, summary) {
  if (!turnId) return;
  try {
    finishTurn({ workspace: process.cwd(), id: turnId, status, summary: oneLine(summary, 80) });
  } catch { /* the registration must not bring the agent down */ }
}

/**
 * @param {CodexItem} item
 * @returns {string}
 */
export function codexStep(item) {
  const itemType = String(item?.type || '');
  if (itemType === 'command_execution' || itemType === 'shell') {
    const command = item.command || item.cmd || '';
    return command ? `→ $ ${clipStep(command)}` : '→ $';
  }
  if (itemType === 'mcp_tool_call' || itemType === 'mcp') {
    const server = item.server || item.mcp || '';
    const tool = item.tool || item.name || item.tool_name || '';
    const label = [server, tool].filter(Boolean).join('.');
    return `→ mcp ${label || 'tool'}`;
  }
  const name = String(item?.name || item?.tool || '');
  if (itemType === 'function_call' || itemType === 'tool_call' || itemType === 'local_shell_call') {
    if (/shell|bash|command/.test(name) || item.command) return `→ $ ${clipStep(item.command || name)}`;
    if (/mcp/i.test(name)) return `→ mcp ${clipStep(name, 60)}`;
    return name ? `→ ${clipStep(name, 60)}` : '';
  }
  if (itemType === 'file_change' && Array.isArray(item.changes)) {
    const file = item.changes.map((change) => change?.path).find(Boolean) || '';
    return file ? `→ edit ${clipStep(file)}` : '';
  }
  if (itemType === 'web_search') return item.query ? `→ search ${clipStep(item.query, 60)}` : '';
  return '';
}

/**
 * The stdout of Codex is left with the thread and the final message. The rest comes as a step.
 * @param {CodexEvent | null | undefined} data
 * @returns {CodexClassification}
 */
export function classifyCodexEvent(data) {
  if (!data || typeof data !== 'object') return { keep: false, step: '' };
  const type = String(data.type || '');
  if (type === 'thread.started' || type === 'error' || type === 'turn.failed') return { keep: true, step: '' };
  if (type !== 'item.started' && type !== 'item.completed') return { keep: false, step: '' };
  const item = data.item || {};
  if (String(item.type || '') === 'agent_message') {
    return type === 'item.completed' ? { keep: false, step: '', final: true } : { keep: false, step: '' };
  }
  const step = type === 'item.started' ? '' : codexStep(item);
  return { keep: false, step };
}

/**
 * Codex held-final sequence accounting (MCP-FIX3). The passthrough holds the
 * last completed agent_message as the candidate final, but it qualifies only
 * when emitted after the last tool item's first sight — the same rule the
 * opencode/cursor finishes apply (final text must follow the last tool
 * call). Counting rule: tool-typed items (per classifyCodexEvent/codexStep
 * taxonomy — command_execution, shell/mcp/function/tool/local-shell calls,
 * file_change, web_search: any item codexStep renders a step for) bump
 * lastToolSeq and count once per item id at first sight (item.started or
 * item.completed, whichever arrives first); later events for the same id
 * never move the sequence. Id-less tool items bump and count per event
 * (they cannot be deduped). Every completed agent_message bumps
 * lastTextSeq and becomes the held candidate. Non-tool items (reasoning,
 * unknown) move neither sequence.
 */
/**
 * @returns {CodexSequenceState}
 */
export function freshCodexSequence() {
  /** @type {CodexSequenceState} */
  const state = {
    seq: 0, lastToolSeq: 0, lastTextSeq: 0,
    seenToolIds: new Set(), toolCalls: 0, heldSeq: 0, heldText: '',
  };
  return state;
}

/**
 * @param {CodexSequenceState | null | undefined} state
 * @param {CodexEvent | null | undefined} data
 * @returns {void}
 */
export function noteCodexSequence(state, data) {
  if (!state || !data || typeof data !== 'object') return;
  const type = String(data.type || '');
  if (type !== 'item.started' && type !== 'item.completed') return;
  const item = data.item || {};
  if (String(item.type || '') === 'agent_message') {
    if (type !== 'item.completed') return;
    state.seq = (state.seq || 0) + 1;
    state.lastTextSeq = state.seq;
    state.heldSeq = state.seq;
    state.heldText = String(item.text || '');
    return;
  }
  if (!codexStep(item)) return;
  const id = String(item.id || item.call_id || '');
  if (id) {
    if (!(state.seenToolIds instanceof Set)) state.seenToolIds = new Set();
    if (state.seenToolIds.has(id)) return;
    state.seenToolIds.add(id);
  }
  state.seq = (state.seq || 0) + 1;
  state.lastToolSeq = state.seq;
  state.toolCalls = (state.toolCalls || 0) + 1;
}

/**
 * Held-final verdict at exit. When tools ran after the held message, the
 * finish is the FIX2 typed incomplete: marker plus the preserved held text
 * with the counted tool items; isError only when no tool item is counted
 * (the tools>0 rule, unreachable by construction here but kept explicit).
 */
/**
 * @param {CodexSequenceState | null | undefined} state
 * @returns {CodexFinalOutcomeResult}
 */
export function codexFinalOutcome(state) {
  const toolCalls = state?.toolCalls || 0;
  const incomplete = (state?.lastToolSeq || 0) > (state?.heldSeq || 0);
  return {
    incomplete,
    isError: incomplete && toolCalls === 0,
    toolCalls,
    text: incomplete ? incompleteResult(toolCalls, state?.heldText) : String(state?.heldText || ''),
  };
}

/**
 * @param {LooseObject | FinishOutcome} obj
 * @param {number} code
 * @returns {never}
 */
function emit(obj, code) {
  process.stdout.write(JSON.stringify({ type: 'result', ...obj }) + '\n');
  process.exit(code);
}
/**
 * @param {string} msg
 * @returns {never}
 */
function fail(msg) { return emit({ is_error: true, result: msg }, 1); }

/**
 * @param {unknown} line
 * @returns {void}
 */
function activity(line) {
  const text = String(line ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return;
  process.stderr.write(`${text}\n`);
}

/**
 * @param {unknown} value
 * @param {number} [max]
 * @returns {string}
 */
function clipStep(value, max = 88) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

// ---- binary resolution -------------------------------------------------
/**
 * Convert a binary path to {cmd, pre}: direct .exe/executable, .js with node.
 * @param {string} bin
 * @returns {Launcher}
 */
function launcher(bin) {
  if (/\.(c|m)?js$/i.test(bin)) return { cmd: process.execPath, pre: [bin] };
  if (IS_WIN && !/\.(exe|com)$/i.test(bin)) {
    // In Windows a non-extension script (launcher JS of npm) is run with node.
    return { cmd: process.execPath, pre: [bin] };
  }
  return { cmd: bin, pre: [] };
}

/**
 * Windows: Read `<name>.cmd` of npm on the PATH and return the actual .exe/.js it runs.
 * @param {string} name
 * @returns {string | undefined}
 */
function binFromCmdShim(name) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const cmd = path.join(dir, `${name}.cmd`);
    if (!fs.existsSync(cmd)) continue;
    const text = fs.readFileSync(cmd, 'utf8');
    const hits = [...text.matchAll(/"%dp0%\\([^"]+)"/g)].map((m) => path.join(dir, m[1] ?? ''));
    const found = hits.reverse().find((p) => fs.existsSync(p));
    if (found) return found;
  }
  return undefined;
}

/**
 * Unix: primer ejecutable `<name>` en el PATH.
 * @param {string} name
 * @returns {string | undefined}
 */
function binFromPath(name) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, name);
    try { fs.accessSync(p, fs.constants.X_OK); if (fs.statSync(p).isFile()) return p; } catch { /* sigue */ }
  }
  return undefined;
}

/**
 * Cursor in Windows uses a launcher .ps1 → we look for the latest installed version.
 * @returns {Launcher | undefined}
 */
function cursorFromVersions() {
  const base = process.env.CURSOR_AGENT_HOME
    || (IS_WIN ? path.join(process.env.LOCALAPPDATA || '', 'cursor-agent')
               : path.join(process.env.HOME || '', '.local', 'share', 'cursor-agent'));
  const vdir = path.join(base, 'versions');
  let dirs = [];
  try { dirs = fs.readdirSync(vdir).filter((d) => /^\d{4}\.\d{1,2}\.\d{1,2}(-\d{2}-\d{2}-\d{2})?-[a-f0-9]+$/.test(d)); } catch { return undefined; }
  /** @type {(d: string) => number} */
  const key = (d) => { const [y = '', m = '', dd = ''] = (d.split('-')[0] || '').split('.'); return Number(y + m.padStart(2, '0') + dd.padStart(2, '0')); };
  dirs.sort((a, b) => key(b) - key(a) || b.localeCompare(a));
  for (const d of dirs) {
    const js = path.join(vdir, d, 'index.js');
    if (!fs.existsSync(js)) continue;
    const bundledNode = path.join(vdir, d, IS_WIN ? 'node.exe' : 'node');
    return { cmd: fs.existsSync(bundledNode) ? bundledNode : process.execPath, pre: [js] };
  }
  return undefined;
}

/**
 * @param {string} name
 * @param {string} envVar
 * @returns {Launcher | undefined}
 */
function resolve(name, envVar) {
  const override = process.env[envVar];
  if (override && fs.existsSync(override)) return launcher(override);
  if (name === 'cursor-agent' && IS_WIN) {
    const v = cursorFromVersions();
    if (v) return v;
  }
  const bin = IS_WIN ? binFromCmdShim(name) : binFromPath(name);
  if (bin) return launcher(bin);
  if (name === 'cursor-agent') return cursorFromVersions();
  return undefined;
}

// ---- actividad en vivo ------------------------------------------------------
/**
 * @param {unknown} name
 * @returns {string}
 */
function verbFromName(name) {
  const low = String(name || '').replace(/ToolCall$/, '').toLowerCase();
  if (/shell|bash|command|terminal/.test(low)) return '$';
  if (/edit|patch|strreplace|search_replace|apply/.test(low)) return 'edit';
  if (/write|create/.test(low)) return 'write';
  if (/delete|remove/.test(low)) return 'delete';
  if (/read|view|cat|open/.test(low)) return 'read';
  if (/grep|semsearch|search/.test(low)) return 'search';
  if (/glob|^ls$|list|dir/.test(low)) return 'list';
  return low || 'tool';
}

/**
 * @param {unknown} file
 * @returns {string}
 */
function prettyPath(file) {
  const cwd = process.cwd().replaceAll('\\', '/').replace(/\/$/, '');
  const norm = String(file ?? '').replaceAll('\\', '/');
  if (cwd && norm.toLowerCase().startsWith(cwd.toLowerCase())) {
    return norm.slice(cwd.length).replace(/^\//, '') || '.';
  }
  return norm;
}

/**
 * @param {unknown} obj
 * @returns {unknown}
 */
function fileOf(obj) {
  if (!obj || typeof obj !== 'object') return '';
  const rec = /** @type {LooseObject} */ (obj);
  return rec.path || rec.filePath || rec.file_path || rec.target_file || rec.target
    || rec.file || rec.uri || rec.targetDirectory || rec.target_directory || '';
}

/**
 * @param {unknown} obj
 * @returns {string}
 */
function commandOf(obj) {
  if (!obj || typeof obj !== 'object') return '';
  const rec = /** @type {LooseObject} */ (obj);
  const command = rec.command || rec.cmd || '';
  return typeof command === 'string' ? command : '';
}

/**
 * @param {unknown} name
 * @param {unknown} args
 * @returns {string}
 */
export function stepFromTool(name, args) {
  const verb = verbFromName(name);
  const file = fileOf(args);
  const command = commandOf(args);
  const rec = args && typeof args === 'object' ? /** @type {LooseObject} */ (args) : null;
  if (verb === '$' || command) {
    const cmd = clipStep(command);
    return cmd ? `→ $ ${cmd}` : '';
  }
  if (file) {
    const glob = rec ? (rec.globPattern || rec.glob || '') : '';
    const suffix = glob && glob !== '*' && glob !== '**/*' ? ` ${clipStep(glob, 24)}` : '';
    return `→ ${verb} ${clipStep(prettyPath(file))}${suffix}`;
  }
  const extra = rec
    ? (rec.pattern || rec.query || rec.globPattern || rec.glob || rec.search || rec.title || '')
    : '';
  const bit = clipStep(extra, 70);
  if (bit) return `→ ${verb} ${bit}`;
  return verb && verb !== 'tool' ? `→ ${verb}` : '';
}

/**
 * @param {unknown} toolCall
 * @returns {string}
 */
function cursorToolLine(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return '';
  const rec = /** @type {LooseObject} */ (toolCall);
  if (typeof rec.name === 'string') {
    return stepFromTool(rec.name, rec.args || rec.arguments || rec.input || {});
  }
  for (const [key, val] of Object.entries(rec)) {
    if (!val || typeof val !== 'object' || Array.isArray(val) || key === 'result') continue;
    const entry = /** @type {LooseObject} */ (val);
    if (!/toolcall$/i.test(key) && !entry.args && !entry.input && !entry.arguments) continue;
    const args = entry.args || entry.arguments || entry.input || {};
    const line = stepFromTool(key, args);
    if (line) return line;
  }
  return '';
}

/**
 * @returns {ShimState}
 */
function freshState() {
  /** @type {ShimState} */
  const state = {
    calls: new Set(),
    seenCallIds: new Set(),
    toolCallCount: 0,
    texts: [],
    errors: [],
    session_id: undefined,
    result: undefined,
    is_error: false,
    acc: '',
    at: 0,
    last: '',
    seq: 0,
    lastTextSeq: 0,
    lastToolSeq: 0,
  };
  return state;
}

/**
 * @param {ShimState} state
 * @returns {void}
 */
function noteTextSeq(state) {
  state.seq = (state.seq || 0) + 1;
  state.lastTextSeq = state.seq;
}

/**
 * @param {ShimState} state
 * @returns {void}
 */
function noteToolSeq(state) {
  state.seq = (state.seq || 0) + 1;
  state.lastToolSeq = state.seq;
  // Segment boundaries: text blocks after this point are the post-tool
  // segment (opencode texts index / cursor accumulated-text length).
  if (Array.isArray(state.texts)) state.finalTextFrom = state.texts.length;
  if (typeof state.acc === 'string') state.finalAccFrom = state.acc.length;
}

/**
 * Tool sequence point under first-sight semantics (MCP-FIX3): the sequence
 * bumps only on the FIRST sight of a call id — dedupe (seenCallIds, the same
 * set rememberCall counts from) gates the bump, so lifecycle updates for an
 * already-seen id (pending->running->completed, or a duplicate completion
 * delivered after the final text) never move lastToolSeq past text emitted
 * after that first sight. Text before any tool event for an id is pre-tool;
 * text after the first event of the last id is post-tool.
 *
 * Counting rule: a call id is counted once, at its first sight in ANY status
 * — pending included: a pending-only first sight is the tool's sequence
 * point and counts as a called tool (rememberCall with no line). Events
 * without an id cannot be deduped: they bump the sequence per event (and
 * count per event only when they produce an activity line, as before).
 */
/**
 * @param {ShimState} state
 * @param {unknown} id
 * @returns {void}
 */
function noteToolFirstSight(state, id) {
  const key = String(id || '');
  if (!key) { noteToolSeq(state); return; }
  if (!(state.seenCallIds instanceof Set)) state.seenCallIds = new Set();
  if (!state.seenCallIds.has(key)) noteToolSeq(state);
}

/**
 * @param {ShimState} state
 * @returns {boolean}
 */
function noFinalAfterTools(state) {
  const tool = state.lastToolSeq || 0;
  return tool > 0 && tool > (state.lastTextSeq || 0);
}

/**
 * Distinct counted tool calls; falls back to remembered activity lines for hand-built states.
 * @param {ShimState} state
 * @returns {number}
 */
function toolCallCountOf(state) {
  if (Number.isFinite(state.toolCallCount)) return state.toolCallCount;
  if (state.calls instanceof Set) return state.calls.size;
  if (Array.isArray(state.calls)) return state.calls.length;
  return 0;
}

/**
 * Disjoint opencode text blocks split at the last tool call. Both segments
 * join by plain concatenation (the evals parser at evals/lib/opencode.mjs
 * does `text += part.text`); hand-built states without a recorded boundary
 * fall back to last-block-only after a tool, all blocks without one.
 */
/**
 * @param {ShimState} state
 * @returns {{pre: string[], post: string[]}}
 */
function textSplit(state) {
  const texts = Array.isArray(state.texts) ? state.texts : [];
  if (state.finalTextFrom !== undefined && Number.isInteger(state.finalTextFrom)) {
    const from = Math.max(0, Math.min(state.finalTextFrom, texts.length));
    return { pre: texts.slice(0, from), post: texts.slice(from) };
  }
  if (state.lastToolSeq) return { pre: texts.slice(0, -1), post: texts.slice(-1) };
  return { pre: [], post: texts };
}

/**
 * Marker line plus the preserved progress text, verbatim (outer trim as on success paths).
 * @param {number} toolCalls
 * @param {unknown} progress
 * @param {string} [refused] the call that ended the turn because nobody could allow it
 * @returns {string}
 */
function incompleteResult(toolCalls, progress, refused = '') {
  const head = `${INCOMPLETE_NO_FINAL_RESULT} Tool calls run: ${toolCalls}.`
    + (refused ? ` The last one was refused, because it needs a permission that nobody can give here: ${refused.replace(/^→ /, '')}` : '');
  const body = String(progress ?? '').trim();
  return body ? `${head}\n${body}` : head;
}

/**
 * @param {unknown} text
 * @returns {string[]}
 */
function pencilLine(text) {
  const clean = String(text ?? '').replace(/[ \t]+/g, ' ').trim();
  return clean ? [`✎ ${clean}`] : [];
}

/**
 * Gather the deltas up to a line jump. The half-word cut is left for the flush of the pause.
 * @param {ShimState} state
 * @param {string} chunk
 * @returns {string[]}
 */
function takeText(state, chunk) {
  if (!chunk) return [];
  if (state.acc && chunk.startsWith(state.acc)) state.acc = chunk;
  else state.acc += chunk;
  const lines = [];
  let fresh = state.acc.slice(state.at);
  let newline = fresh.indexOf('\n');
  while (newline >= 0) {
    lines.push(...pencilLine(fresh.slice(0, newline)));
    state.at += newline + 1;
    fresh = state.acc.slice(state.at);
    newline = fresh.indexOf('\n');
  }
  return lines;
}

/**
 * @param {ShimState} state
 * @returns {string[]}
 */
function flushText(state) {
  const lines = pencilLine(state.acc.slice(state.at));
  state.at = state.acc.length;
  return lines;
}

/**
 * @param {ShimState} state
 * @param {unknown} id
 * @param {string} line
 * @returns {string[]}
 */
function rememberCall(state, id, line) {
  const key = String(id || '');
  if (key) {
    if (!(state.seenCallIds instanceof Set)) state.seenCallIds = new Set();
    if (!state.seenCallIds.has(key)) {
      state.seenCallIds.add(key);
      state.toolCallCount = (state.toolCallCount || 0) + 1;
    }
  } else if (line) {
    state.toolCallCount = (state.toolCallCount || 0) + 1;
  }
  if (!line) return [];
  if (key && state.calls instanceof Set && state.calls.has(key)) return [];
  if (key && state.calls instanceof Set) state.calls.add(key);
  return [line];
}

/**
 * Translate a stream-json event from Cursor to activity lines.
 * @param {StreamEvent | null | undefined} ev
 * @param {ShimState} state
 * @returns {string[]}
 */
export function onCursorEvent(ev, state) {
  if (!ev || typeof ev !== 'object') return [];
  if (typeof ev.session_id === 'string' && ev.session_id) state.session_id = ev.session_id;
  else if (typeof ev.chatId === 'string' && ev.chatId) state.session_id ||= ev.chatId;
  const type = String(ev.type || '');
  if (type === 'result' || type === 'summary') {
    const lines = flushText(state);
    noteTextSeq(state);
    if (typeof ev.result === 'string') state.result = ev.result;
    else if (typeof ev.text === 'string' && state.result === undefined) state.result = ev.text;
    state.is_error = Boolean(ev.is_error) || ev.subtype === 'error';
    return lines;
  }
  if (type === 'tool_call') {
    const id = String(ev.call_id || ev.callId || ev.tool_call_id || '');
    noteToolFirstSight(state, id);
    const lines = flushText(state);
    const line = cursorToolLine(ev.tool_call) || stepFromTool(ev.name || '', ev.input || ev.args || {});
    lines.push(...rememberCall(state, id, line));
    return lines;
  }
  if (type === 'assistant' || type === 'message') {
    const content = ev.message?.content ?? ev.content ?? ev.text ?? ev.delta;
    const lines = [];
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'tool_use' || block.type === 'tool_call') {
          const id = String(block.id || '');
          noteToolFirstSight(state, id);
          lines.push(...flushText(state));
          lines.push(...rememberCall(state, id, stepFromTool(block.name || block.tool || '', block.input || block.args || {})));
        } else if (block.type === 'text' || typeof block.text === 'string') {
          if (String(block.text || '').trim()) noteTextSeq(state);
          lines.push(...takeText(state, block.text || ''));
        }
      }
      return lines;
    }
    if (typeof content === 'string') {
      if (content.trim()) noteTextSeq(state);
      return takeText(state, content);
    }
  }
  return [];
}

/**
 * Translates JSONL's OpenCode event to activity lines and accumulates the final text.
 * @param {StreamEvent | null | undefined} ev
 * @param {ShimState} state
 * @returns {string[]}
 */
export function onOpencodeEvent(ev, state) {
  if (!ev || typeof ev !== 'object') return [];
  state.session_id ||= ev.sessionID || ev.session_id;
  if (ev.type === 'text' && ev.part?.text) {
    if (String(ev.part.text).trim()) noteTextSeq(state);
    state.texts.push(ev.part.text);
    return takeText(state, ev.part.text);
  }
  if (ev.type === 'tool_use' || ev.type === 'tool') {
    const part = /** @type {OpencodePart} */ (ev.part || ev);
    const status = part.state?.status;
    const id = String(part.id || part.callID || part.callId || '');
    noteToolFirstSight(state, id);
    if (status === 'pending') {
      // Pending is this tool's sequence point (first sight above) and counts
      // as a called tool even if no later lifecycle event arrives; the
      // activity line still waits for the first non-pending event, so count
      // without emitting (rememberCall with no line).
      return rememberCall(state, id, '');
    }
    const args = part.state?.input || part.input || {};
    const line = stepFromTool(part.tool || part.name || 'tool', args);
    // Without a person to ask, OpenCode refuses and ends the turn there, with exit code 0.
    state.refused = status === 'error' && /rejected permission/i.test(String(part.state?.error ?? '')) ? line : '';
    return rememberCall(state, id, line);
  }
  if (ev.type === 'error') {
    const msg = opencodeErrorText(ev);
    state.errors.push(msg);
    return [`✗ ${clipStep(clarifyErrorText('opencode', state.model, msg), 120)}`];
  }
  return [];
}

/**
 * @param {unknown} stdout
 * @returns {string}
 */
function scanCursorResult(stdout) {
  const lines = String(stdout || '').split(/\r?\n/).filter((line) => line.trim()).reverse();
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && parsed.type === 'result' && typeof parsed.result === 'string') {
        return parsed.result;
      }
    } catch { /* line No JSON */ }
  }
  return '';
}

/**
 * @param {StreamEvent | null | undefined} ev
 * @returns {string}
 */
function opencodeErrorText(ev) {
  const err = ev?.error;
  /** @type {string[]} */
  const found = [];
  /** @type {(value: unknown) => void} */
  const push = (value) => {
    if (typeof value === 'string' && value.trim()) found.push(value.trim());
  };
  if (typeof err === 'string') push(err);
  if (err && typeof err === 'object') {
    const errRec = /** @type {LooseObject} */ (err);
    const errData = /** @type {{message?: unknown} | undefined} */ (errRec.data);
    push(errData?.message);
    push(errRec.message);
    if (typeof errRec.data === 'string') push(errRec.data);
    if (typeof errRec.name === 'string' && !/^error$/i.test(errRec.name)) push(errRec.name);
  }
  push(ev?.message);
  push(ev?.data?.message);
  return found.find((item) => !/^error$/i.test(item)) || found[0] || 'error';
}

/**
 * A peeled "error" with the requested model is said to be clear. You don't stick the stream.
 * @param {string} agent
 * @param {string | undefined} model
 * @param {unknown} text
 * @returns {string}
 */
export function clarifyErrorText(agent, model, text) {
  const raw = String(text ?? '').replace(/\s+/g, ' ').trim();
  const vague = !raw || /^error\.?$/i.test(raw);
  const missing = /not found|does not exist|unknown model|invalid model|no such model|is not valid|isn't valid|not supported|not available|no existe/i.test(raw);
  // The model selector of the TUI will show it as "not available with your account."
  if (model && missing) { try { noteModelError(agent, model, raw); } catch { /* opcional */ } }
  if (model && (vague || missing)) return `model '${model}' does not exist for ${agent}`;
  return raw || `error de ${agent}`;
}

/**
 * @param {unknown} text
 * @returns {string}
 */
export function capResult(text) {
  const clean = String(text ?? '').trim();
  if (clean.length <= RESULT_LIMIT) return clean;
  return `${clean.slice(0, RESULT_LIMIT - RESULT_NOTE.length)}${RESULT_NOTE}`;
}

/**
 * @param {ShimState} state
 * @param {unknown} stdout
 * @param {unknown} err
 * @param {string | undefined} [model]
 * @returns {FinishOutcome}
 */
export function finishCursor(state, stdout, err, model = '') {
  // Accumulated text splits at the last tool call (finalAccFrom): the
  // post-tool segment is the final candidate, the pre-tool segment is the
  // progress an incomplete finish preserves. No recorded boundary (hand-built
  // states) keeps the whole accumulation on both sides, as before.
  const accRaw = String(state.acc || '');
  const accFrom = state.finalAccFrom !== undefined && Number.isInteger(state.finalAccFrom)
    ? Math.max(0, Math.min(state.finalAccFrom, accRaw.length))
    : null;
  const accPost = (accFrom == null ? accRaw : accRaw.slice(accFrom)).replace(/\s+/g, ' ').trim();
  const accPre = (accFrom == null ? accRaw : accRaw.slice(0, accFrom)).replace(/\s+/g, ' ').trim();
  const explicitResult = typeof state.result === 'string' && state.result.trim() ? state.result : '';
  const scanned = explicitResult ? '' : scanCursorResult(stdout);
  const result = explicitResult || scanned || accPost;
  // An explicit result event (or a scanned result line) is the final answer
  // by definition — by-design trust: detection never reopens it, even when
  // only progress text precedes it or a duplicate tool_call follows it
  // (pinned by the MCP-FIX3 explicit-result test; changing this is a
  // deliberate protocol decision). Accumulated text only counts when it was
  // emitted after the last tool call's first sight. Otherwise the finish is
  // typed incomplete: the
  // accumulated progress text is preserved after the marker with the
  // tool-call count, and is_error is set only when no call is counted.
  if (!state.is_error && !explicitResult && !scanned && noFinalAfterTools(state)) {
    const toolCalls = toolCallCountOf(state);
    return {
      is_error: toolCalls === 0,
      result: incompleteResult(toolCalls, accPre),
      session_id: state.session_id,
    };
  }
  if (!result) {
    const last = String(err || '').split(/\n/).map((line) => line.trim()).filter(Boolean).at(-1) || '';
    return {
      is_error: true,
      result: capResult(clarifyErrorText('cursor', model, last || 'Cursor did not return JSON.')),
      session_id: state.session_id,
    };
  }
  const text = state.is_error ? clarifyErrorText('cursor', model, result) : result;
  return {
    is_error: Boolean(state.is_error),
    // Happy path: a successful final result is returned complete (no cap);
    // only error diagnostics stay bounded by capResult.
    result: state.is_error ? capResult(text) : String(text).trim(),
    session_id: state.session_id,
  };
}

/**
 * @param {ShimState} state
 * @param {string | undefined} [model]
 * @returns {FinishOutcome}
 */
export function finishOpencode(state, model = '') {
  // OpenCode text blocks are disjoint fragments: the final answer is the
  // plain concatenation of every post-last-tool block (as the evals parser
  // joins them); earlier blocks are progress narration.
  const { pre, post } = textSplit(state);
  const finalText = post.join('').trim();
  // Only text emitted after the last tool call is the final answer; earlier
  // text is progress narration and must never finish as success. The
  // incomplete finish preserves the joined pre-tool progress after the
  // marker with the tool-call count; is_error only when no call is counted.
  if (!state.errors?.length && noFinalAfterTools(state)) {
    const toolCalls = toolCallCountOf(state);
    return {
      is_error: toolCalls === 0,
      result: incompleteResult(toolCalls, pre.join(''), state.refused),
      session_id: state.session_id,
    };
  }
  const raw = state.errors?.length ? state.errors.at(-1) : finalText;
  const text = state.errors?.length
    ? clarifyErrorText('opencode', model, raw)
    : (raw || 'OpenCode did not return text.');
  const failed = Boolean(state.errors?.length) || !raw;
  return {
    is_error: failed,
    // Happy path: a successful final result is returned complete at the shim
    // (the bridge owns the sync ceiling); only error diagnostics stay
    // bounded by capResult.
    result: failed ? capResult(text) : text,
    session_id: state.session_id,
  };
}

// ---- adaptadores ------------------------------------------------------------
/**
 * @returns {TranslatedSpec}
 */
function opencodeSpec() {
  const l = resolve('opencode', 'OPENCODE_BIN');
  if (!l) fail('I did not find OpenCode in the PATH (install it or define OPENCODE_BIN).');
  const args = ['run', ...opencodeSubagentArgs(opencodeHasStandalone(l)), '--format', 'json'];
  const model = opts.model || process.env.OPENCODE_DEFAULT_MODEL;
  if (model) args.push('-m', model);
  if (opts.resume) args.push('-s', opts.resume);
  if (opts['permission-mode'] === 'plan') args.push('--agent', 'plan');
  const turned = attachTurn('opencode', prompt);
  // OpenCode resolves relative paths against the git repo root, not against the cwd.
  const text = `[Directorio de trabajo: ${process.cwd()} (las rutas relativas son relativas a este directorio)]\n\n${turned.prompt}`;
  // Prompt hygiene: the prompt travels on stdin (runTranslated pipes
  // spec.stdinText), never in argv where any local process could read it
  // from the process list. Same pattern as evals/lib/opencode.mjs, which
  // already runs `opencode run` with the prompt on stdin and no message
  // positional.
  return {
    cmd: l.cmd,
    args: [...l.pre, ...args],
    stdinText: text,
    kind: 'opencode',
    env: silkaChildEnv('opencode', prompt),
    turnId: turned.turnId,
    author: turned.author,
    userText: turned.userText,
    promptText: text,
    model: opts.model || '',
  };
}

/**
 * Policy → Cursor flags in headless mode (-p). Without --force, Cursor rejects all
 * shell command out of your allowlist (default only `ls`), so you can't
 * correr tests ni git.
 *  - read-only / plan  → --mode plan (sin escritura ni shell)
 *  - workspace-write   → macOS/Linux: --sandbox enabled --force (sandbox real de Cursor)
 *                        Windows: Cursor no tiene sandbox; --force, salvo SILKA_CURSOR_FORCE=0
 *                        (entonces solo corre lo que permita ~/.cursor/cli-config.json)
 *  - danger-full-access → --force sin sandbox
 * @param {{ model?: string, resume?: string, permissionMode?: string, policy?: string, platform?: string, env?: Record<string, string | undefined> }} [options]
 */
export function cursorLaunchArgs({ model, resume, permissionMode, policy = 'workspace-write', platform = process.platform, env = process.env } = {}) {
  const args = ['-p', '--output-format', 'stream-json', '--stream-partial-output', '--trust'];
  if (model) args.push('--model', model);
  if (resume) args.push('--resume', resume);
  const plan = permissionMode === 'plan' || policy === 'read-only';
  if (plan) args.push('--mode', 'plan');
  else if (policy === 'danger-full-access') args.push('--force');
  else if (platform !== 'win32') args.push('--sandbox', 'enabled', '--force');
  else if (env.SILKA_CURSOR_FORCE !== '0') args.push('--force');
  return args;
}

function executionPolicy() {
  try {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    const config = JSON.parse(fs.readFileSync(path.join(root, 'agent-rack.config.json'), 'utf8'));
    return config.security?.executionPolicy || 'workspace-write';
  } catch {
    return 'workspace-write';
  }
}

/**
 * @returns {TranslatedSpec}
 */
function cursorSpec() {
  const l = resolve('cursor-agent', 'CURSOR_AGENT_BIN');
  if (!l) fail('I did not find cursor-agent (install it with https://cursor.com/cli or define CURSOR_AGENT_BIN).');
  // Stream-json emits every tool when using it. --stream-partial-output commands
  // the text in deltas, so that the hue appears while the model writes.
  // --force solo con danger-full-access. plan sigue siendo --mode plan.
  const args = cursorLaunchArgs({
    model: opts.model,
    resume: opts.resume,
    permissionMode: opts['permission-mode'],
    policy: executionPolicy(),
  });
  const turned = attachTurn('cursor', prompt);
  // Residual (argv-only by interface): cursor-agent takes the prompt as a
  // positional argv argument; `cursor-agent --help` (captured 2026-12-10)
  // shows "Usage: agent [options] [command] [prompt...]" and no stdin or
  // prompt-file option anywhere, unlike codex/opencode above. The prompt
  // therefore stays in argv for cursor until Cursor ships such an option.
  args.push(turned.prompt);
  return {
    cmd: l.cmd,
    args: [...l.pre, ...args],
    kind: 'cursor',
    env: { CURSOR_INVOKED_AS: 'cursor-agent', ...silkaChildEnv('cursor', prompt) },
    turnId: turned.turnId,
    author: turned.author,
    userText: turned.userText,
    promptText: turned.prompt,
    model: opts.model || '',
  };
}

// ---- Codex: passthrough -----------------------------------------------------
// agent-rack already stop JSONL from `codex exec --json`. We only solve the binary and
// We reorder `resume exec ...` - > `exec resume ...` (so weapon agent-rack the summary
// when the first arg configured is this script).
/**
 * A read-only turn may not ask to leave its sandbox. The configuration of the user can name an
 * automatic reviewer of approvals, and that one would let it write. A turn that writes may still
 * ask, unless SILKA_CODEX_ESCALATION=0. The hub sets that for the workers whose environment it prepares.
 * @param {string[]} args
 * @param {Record<string, string | undefined>} env
 * @returns {string[]}
 */
function keepInSandbox(args, env) {
  const at = args[1] === 'resume' ? 2 : 1;
  const readOnly = args.some((arg, i) => (arg === '--sandbox' && args[i + 1] === 'read-only') || arg === '--sandbox=read-only' || arg === 'sandbox_mode="read-only"');
  return args[0] === 'exec' && (readOnly || env.SILKA_CODEX_ESCALATION === '0') ? [...args.slice(0, at), '-c', 'approval_policy="never"', ...args.slice(at)] : args;
}

/**
 * `exec resume` of this Codex does not accept `--sandbox`; the thread already has its own.
 * @param {string[]} argv
 * @param {Record<string, string | undefined>} [env]
 * @returns {string[]}
 */
export function normalizeCodexArgs(argv, env = process.env) {
  const args = argv[0] === 'resume' && argv[1] === 'exec' ? ['exec', 'resume', ...argv.slice(2)] : [...argv];
  if (args[0] !== 'exec' || args[1] !== 'resume') return keepInSandbox(args, env);
  // `exec resume` rejects --sandbox, but accepts -c. We translated it so that the turn
  // resumed keep the same sandbox and do not run with the user's config.toml.
  /** @type {string[]} */
  const next = [];
  for (let i = 0; i < args.length; i += 1) {
    const currentArg = args[i];
    if (currentArg === undefined) continue;
    /** @type {string | undefined} */
    let mode;
    if (currentArg === '--sandbox') { mode = args[i + 1]; i += 1; }
    else if (String(currentArg || '').startsWith('--sandbox=')) mode = String(currentArg).slice('--sandbox='.length);
    if (mode !== undefined) { if (mode) next.push('-c', `sandbox_mode="${mode}"`); continue; }
    next.push(currentArg);
  }
  return keepInSandbox(next, env);
}

/**
 * SEC-15 (1.1): every agent who launches this shim is a sub- agent of Silka (su SILKA_DEPTH es al
 * minus 1). If that level already reaches the maximum depth, Codex starts without the agent-rack server
 * of the overall user config. It is an override by execution (-c), not a change of config; the
 * effect is verified with `codex mcp list --json` (enabled: false).
 * major, the server remains and the bridge itself hides the tools they delegate.
 */
/**
 * @param {NodeJS.ProcessEnv} [env]
 * @param {number | null} [childDepth]
 * @returns {string[]}
 */
export function codexSubagentArgs(env = process.env, childDepth = null) {
  const depth = childDepth ?? Number(env.SILKA_DEPTH || 0) + 1;
  const max = Number(env.SILKA_MAX_DEPTH ?? 1);
  return depth >= (Number.isFinite(max) ? max : 1) ? ['-c', 'mcp_servers.agent-rack.enabled=false'] : [];
}

/**
 * SEC-15 (1.1): OpenCode 2.x launches its MCP servers from a background service that does not inherit
 * the `opencode run` environment; the session bridge was born without SILKA_DEPTH and offered agent_session_create.
 * With --standalone the server is private and its gridges inherit SILKA_DEPTH, so the bridge hides the
 * tools that delegate (verified with real opencode: depth 0 exposes agent_*, depth 1 only silka_state,
 * silka_changes y silka_decisions).
 */
/**
 * @param {boolean} [supportsStandalone]
 * @returns {string[]}
 */
export function opencodeSubagentArgs(supportsStandalone = true) {
  return supportsStandalone ? ['--standalone'] : [];
}

/**
 * Versions of OpenCode without service in the background do not support --standalone: it is detected in their help.
 * @param {Launcher} l
 * @returns {boolean}
 */
function opencodeHasStandalone(l) {
  try {
    const r = spawnSync(l.cmd, [...l.pre, 'run', '--help'], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    return /--standalone/.test(`${r.stdout || ''}${r.stderr || ''}`);
  } catch {
    return false;
  }
}

/**
 * @param {string[]} argv
 * @returns {void}
 */
function runCodex(argv) {
  const l = resolve('codex', 'CODEX_BIN');
  if (!l) { process.stderr.write('I did not find Codex in the PATH (npm install -g @openai/codex or define CODEX_BIN).\n'); process.exit(127); }
  const args = normalizeCodexArgs(argv);
  const rawPrompt = args.at(-1) ?? '';
  const turned = attachTurn('codex', rawPrompt);
  turnLog = openTurnLog('codex', turned);
  const gate = createToolGate();
  // Prompt hygiene: the prompt goes to codex on stdin with "-" in the
  // prompt slot, never in argv where any local process could read it
  // from the process list. `codex exec --help` (captured 2026-12-10):
  // "If not provided as an argument (or if `-` is used), instructions
  // are read from stdin"; `codex exec resume --help` says the same for
  // its PROMPT. (Last-arg-is-the-prompt is the pre-existing passthrough
  // assumption of this function, unchanged.)
  if (args.length) args[args.length - 1] = '-';
  const child = spawn(l.cmd, [...l.pre, ...codexSubagentArgs(process.env, Number(silkaChildEnv('codex', rawPrompt).SILKA_DEPTH)), ...args], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...agentEnv(process.env), ...silkaChildEnv('codex', rawPrompt) },
  });
  child.stdin?.on('error', () => {});
  child.stdin?.end(turned.prompt);
  const held = { final: '', text: '' };
  const seqState = freshCodexSequence();
  let out = '';
  let err = '';
  let buf = '';
  /** @type {(line: string) => void} */
  const take = (line) => {
    let trimmed = line.replace(/\r$/, '');
    if (!trimmed.trim()) return;
    /** @type {CodexEvent} */
    let data;
    try { data = JSON.parse(trimmed); } catch {
      const step = clipStep(trimmed, 120);
      if (step) process.stderr.write(`${step}\n`);
      err += `${step}\n`;
      return;
    }
    gate.observe(codexToolPhase(data));
    noteCodexSequence(seqState, data);
    if (String(data.type || '') === 'error') {
      const model = modelFromArgs(args);
      const current = typeof data.message === 'string' ? data.message : '';
      const next = clarifyErrorText('codex', model, current || 'error');
      if (model && next !== current) {
        data = { ...data, message: next };
        trimmed = JSON.stringify(data);
      }
    }
    if (String(data.type || '') === 'thread.started' && data.thread_id) turnLog.conversation('thread', data.thread_id);
    const kind = classifyCodexEvent(data);
    if (kind.final) {
      if (held.final) {
        const step = `✎ ${clipStep(held.text, 88)}`;
        process.stderr.write(`${step}\n`);
        err += `${step}\n`;
      }
      held.final = trimmed;
      held.text = String(data.item?.text || '');
      return;
    }
    if (kind.keep) {
      process.stdout.write(`${trimmed}\n`);
      out += `${trimmed}\n`;
    }
    if (kind.step) {
      process.stderr.write(`${kind.step}\n`);
      err += `${kind.step}\n`;
      noteActivity(kind.step);
    }
  };
  child.stdout?.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl = buf.indexOf('\n');
    while (nl >= 0) {
      take(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\n');
    }
  });
  child.stderr?.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    err += text;
    for (const line of text.split(/\n/)) {
      const step = clipStep(redactSecrets(line), 120);
      if (step) process.stderr.write(`${step}\n`);
    }
  });
  listenStop(child, gate, turned.turnId);
  child.on('error', (e) => { process.stderr.write(`No pude iniciar codex: ${e.message}\n`); process.exit(127); });
  whenAgentExits(child, (code) => {
    if (userStop) {
      closeTurn(turned.turnId, 'done', 'interrupted by the user');
      try { turnLog.interrupt('interrupted by the user'); } catch { /* the history does not stop the output */ }
      Promise.resolve(turnLog.finish('interrupted by the user')).finally(() => process.exit(0));
      return;
    }
    if (buf.trim()) take(buf);
    // Held-final sequence check (MCP-FIX3): a held agent_message qualifies
    // as the final answer only when emitted after the last tool item. When
    // it does not, emit the FIX2 typed incomplete instead of plain success:
    // the held event's text becomes marker + preserved progress + counted
    // tool items (isError per the tools>0 rule mirrors the exit code).
    let finalText = held.text;
    let exitCode = code ?? 1;
    let failed = Boolean(code);
    if (held.final) {
      let finalLine = held.final;
      const outcome = codexFinalOutcome(seqState);
      if (outcome.incomplete) {
        finalText = outcome.text;
        try {
          const parsed = JSON.parse(held.final);
          if (parsed && typeof parsed === 'object' && parsed.item && typeof parsed.item === 'object') {
            parsed.item.text = outcome.text;
            finalLine = JSON.stringify(parsed);
          }
        } catch { /* keep the raw line; the marker still rides the turn log */ }
        if (outcome.isError) {
          failed = true;
          if (!exitCode) exitCode = 1;
        }
      }
      process.stdout.write(`${finalLine}\n`);
      out += `${finalLine}\n`;
    }
    const status = failed ? 'failed' : 'done';
    closeTurn(turned.turnId, status, finalText);
    writeLog({ cmd: l.cmd, args, promptText: turned.prompt, kind: 'codex' }, code, out, err);
    if (finalText) turnLog.agent(finalText);
    Promise.resolve(turnLog.finish(finalText)).finally(() => process.exit(exitCode));
  });
}

/**
 * @param {unknown} text
 * @param {number} [max]
 * @returns {string}
 */
function clipLog(text, max = 700_000) {
  const raw = String(text ?? '');
  if (raw.length <= max) return raw;
  return `…(log rotado, ${raw.length} caracteres)\n${raw.slice(-max)}`;
}

/**
 * @param {LogSpec} spec
 * @param {number | null | undefined} code
 * @param {string} out
 * @param {string} err
 * @returns {void}
 */
function writeLog(spec, code, out, err) {
  if (process.env.AGENT_SHIM_NO_LOG) return;
  try {
    const logDir = path.join(silkaConfigDir(), 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const name = spec.kind || target || 'agent';
    const file = path.join(logDir, `last-${name}.log`);
    const prev = `${file}.1`;
    if (fs.existsSync(file)) {
      try {
        fs.rmSync(prev, { force: true });
        fs.renameSync(file, prev);
      } catch { /* se sobreescribe igual */ }
    }
    const body = redactSecrets([
      `cwd=${process.cwd()}`,
      `cmd=${spec.cmd} ${(spec.args || []).slice(0, -1).join(' ')} <prompt>`,
      `exit=${code}`,
      '--- prompt',
      String(spec.promptText || '').slice(0, 8000),
      '--- stdout',
      clipLog(out),
      '--- stderr',
      clipLog(err),
      '',
    ].join('\n'));
    fs.writeFileSync(file, body);
  } catch { /* el log es opcional */ }
}

/** @type {TurnLog} */
const noopLog = {
  tool() {},
  agent() {},
  conversation() {},
  interrupt() {},
  finish() { return Promise.resolve(''); },
};
// turnLog is re-bound per turn to createTurnLog(...) (transcript.mjs). Its
// methods match TurnLog above; noopLog is the no-turn fallback.
/** @type {TurnLog} */
let turnLog = noopLog;

/**
 * @param {string} agent
 * @param {TurnLike | null | undefined} turned
 * @returns {TurnLog}
 */
function openTurnLog(agent, turned) {
  if (!turned?.turnId) return noopLog;
  return createTurnLog({
    turnId: turned.turnId,
    workspace: process.cwd(),
    agent,
    author: turned.author,
    prompt: turned.userText,
  });
}

/**
 * @param {string} line
 * @returns {void}
 */
function noteActivity(line) {
  const text = String(line || '');
  if (text.startsWith('✎')) turnLog.agent(text.slice(1).trim());
  else if (text.startsWith('→') || text.startsWith('✗')) {
    turnLog.tool({
      name: text.startsWith('✗') ? 'error' : 'tool',
      target: text.replace(/^[→✗]\s*/, ''),
      detail: text,
      line: text,
    });
  }
}

/** @type {WeakMap<ShimChildProcess, DescendantTracker>} */
const trackers = new WeakMap();
/**
 * @param {ShimChildProcess} child
 * @returns {DescendantTracker}
 */
function trackerFor(child) {
  const existing = trackers.get(child);
  if (existing) return existing;
  const created = trackDescendants(child.pid);
  trackers.set(child, created);
  return created;
}

/**
 * @param {ShimChildProcess} child
 * @param {ToolGate} gate
 * @param {string | undefined} turnId
 * @returns {void}
 */
function watchInterrupt(child, gate, turnId) {
  const id = String(turnId || '').trim();
  if (!id) return;
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped || userStop) return;
    /** @type {{turnId?: unknown} | null} */
    let order;
    try {
      if (!fs.existsSync(interruptPath(id))) return;
      order = readInterrupt(id);
      if (!order || String(order.turnId) !== id) return;
    } catch {
      return;
    }
    stopped = true;
    clearInterval(timer);
    Promise.resolve(waitOutTool(gate)).finally(() => {
      clearInterrupt(id);
      if (child.exitCode != null || child.signalCode != null) return;
      userStop = true;
      // User-requested interference: forced at once. Windows taskkill without / F
      // it does not stop console processes and it was only 2 s of waiting.
      signalProcessTree(child.pid, { force: true });
      killTracked(trackerFor(child));
    });
  }, 200);
  timer.unref?.();
  child.on('exit', () => {
    stopped = true;
    clearInterval(timer);
  });
}

/**
 * @param {ShimChildProcess} child
 * @param {ToolGate | null} gate
 * @param {string | undefined} turnId
 * @returns {void}
 */
function listenStop(child, gate, turnId) {
  trackerFor(child);
  if (gate) watchInterrupt(child, gate, turnId);
  const stop = () => {
    signalProcessTree(child.pid);
    const force = setTimeout(() => { if (!IS_WIN || child.exitCode === null) signalProcessTree(child.pid, { force: true }); killTracked(trackerFor(child)); }, 2000);
    force.unref?.();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  if (IS_WIN) process.on('SIGBREAK', stop);
}

/**
 * The end is `exit` plus a short margin. `close` may not arrive if a child leaves stdout open.
 * @param {ShimChildProcess} child
 * @param {(code: number | null | undefined) => void} after
 * @returns {void}
 */
function whenAgentExits(child, after) {
  let ended = false;
  /** @param {number | null | undefined} code @param {number} wait for what the ones it killed still had to say */
  const end = (code, wait) => {
    if (ended) return;
    ended = true;
    // In Windows the number of the finished CLI may already belong to another program.
    if (!IS_WIN) signalProcessTree(child.pid, { force: true });
    killTracked(trackerFor(child)); // what it left running
    setTimeout(() => after(code ?? 1), wait);
  };
  // `close` means that nobody holds its output any more, so there is nothing to wait for.
  child.on('close', (code) => end(code, 0));
  // Something that it left running may hold it for ever.
  child.on('exit', (code) => setTimeout(() => end(code, 50), 400));
}

/**
 * @param {ShimState} state
 * @param {string[]} lines
 * @returns {void}
 */
function publish(state, lines) {
  for (const line of lines) {
    if (!line || line === state.last) continue;
    state.last = line;
    activity(line);
  }
}

/**
 * @param {TranslatedSpec} spec
 * @returns {void}
 */
function runTranslated(spec) {
  turnLog = openTurnLog(spec.kind, spec);
  const gate = createToolGate();
  const child = spawn(spec.cmd, spec.args, {
    cwd: process.cwd(),
    env: { ...agentEnv(process.env), ...(spec.env || {}) },
    // Prompt hygiene: a spec with stdinText (opencode) gets a piped stdin
    // carrying the prompt; cursor stays argv (see cursorSpec residual).
    stdio: [spec.stdinText !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  if (spec.stdinText !== undefined && child.stdin) {
    const stdin = child.stdin;
    stdin.on('error', () => {});
    stdin.end(spec.stdinText);
  }
  const state = freshState();
  state.model = spec.model || '';
  let out = '';
  let err = '';
  let buf = '';
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let pause;
  const armPause = () => {
    clearTimeout(pause);
    if (!state.acc.slice(state.at).trim()) return;
    pause = setTimeout(() => publish(state, flushText(state)), 450);
    pause.unref?.();
  };
  let said = '';
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let quiet;
  let ended = false;
  // After its final answer, `opencode run` says `background_wait` and waits for every command its agent left in the
  // background. A test server never ends, so the turn stayed open until its limit. One that does end wakes the agent, and that stops this.
  const endWhenQuiet = () => {
    quiet = setTimeout(() => {
      if (child.exitCode !== null) return;
      ended = true; // What OpenCode says while it is closed is not about the work.
      signalProcessTree(child.pid, { force: true });
    }, Number(process.env.SILKA_OPENCODE_QUIET_MS) || 60000);
  };
  /** @type {(line: string) => void} */
  const feed = (line) => {
    if (ended || !line.trim()) return;
    /** @type {StreamEvent} */
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    clearTimeout(quiet);
    if (spec.kind === 'opencode' && ev.type === 'background_wait') endWhenQuiet();
    gate.observe(spec.kind === 'cursor' ? cursorToolPhase(ev) : opencodeToolPhase(ev));
    const lines = spec.kind === 'cursor' ? onCursorEvent(ev, state) : onOpencodeEvent(ev, state);
    publish(state, lines);
    for (const outLine of lines) noteActivity(outLine);
    if (state.session_id) {
      turnLog.conversation(spec.kind === 'cursor' ? 'chat' : 'session', state.session_id);
      if (said !== state.session_id) {
        said = state.session_id;
        // The hub can only continue a turn that dies halfway if it already knows the conversation.
        // A message without content adds nothing to the answer.
        process.stdout.write(JSON.stringify({ type: 'assistant', session_id: said, content: [] }) + '\n');
      }
      try {
        const linkArg = { sessionId: state.session_id, turnId: spec.turnId, workspace: process.cwd() };
        writeSessionTurnLink(linkArg);
      } catch { /* the link should not lie to the shim */ }
    }
    armPause();
  };
  child.stdout?.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    out += text;
    buf += text;
    let nl = buf.indexOf('\n');
    while (nl >= 0) {
      feed(buf.slice(0, nl).replace(/\r$/, ''));
      buf = buf.slice(nl + 1);
      nl = buf.indexOf('\n');
    }
  });
  // The CLI stderr is not sent back: ours is only short activity.
  child.stderr?.on('data', (chunk) => { err += chunk.toString('utf8'); });
  listenStop(child, gate, spec.turnId);
  child.on('error', (e) => fail(`No pude iniciar ${target}: ${e.message}`));
  whenAgentExits(child, (code) => {
    clearTimeout(quiet);
    if (userStop) {
      clearTimeout(pause);
      closeTurn(spec.turnId, 'done', 'interrupted by the user');
      try { turnLog.interrupt('interrupted by the user'); } catch { /* the history does not stop the output */ }
      Promise.resolve(turnLog.finish('interrupted by the user')).finally(() => {
        emit({ is_error: false, result: 'interrupted by the user', session_id: state.session_id }, 0);
      });
      return;
    }
    clearTimeout(pause);
    if (buf.trim()) feed(buf);
    clearTimeout(pause);
    publish(state, flushText(state));
    writeLog(spec, code, out, err);
    const result = spec.kind === 'cursor'
      ? finishCursor(state, out, err, spec.model)
      : finishOpencode(state, spec.model);
    closeTurn(spec.turnId, result.is_error ? 'failed' : 'done', result.result);
    Promise.resolve(turnLog.finish(result.result)).finally(() => {
      emit(result, result.is_error ? (code || 1) : 0);
    });
  });
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  return path.resolve(entry) === fileURLToPath(import.meta.url);
}

// ---- main -------------------------------------------------------------------
/**
 * @param {string[]} args
 * @returns {string}
 */
function modelFromArgs(args) {
  for (let i = 0; i < args.length; i++) {
    const nextArg = args[i + 1];
    if ((args[i] === '--model' || args[i] === '-m') && nextArg && !String(nextArg).startsWith('-')) return nextArg;
    const eq = String(args[i] || '').match(/^--model=(.*)$/);
    if (eq?.[1]) return eq[1];
  }
  return '';
}

if (isDirectRun()) {
  const [name, ...rest] = process.argv.slice(2);
  target = name;
  const parsed = parseShimArgs(rest);
  opts = parsed.opts;
  prompt = parsed.prompt;
  if (target === 'codex') {
    runCodex(rest);
  } else if (target === 'resume' && rest[0] === 'codex') {
    // agent-rack inserts `resume` just after the first arg (this script).
    runCodex(['resume', ...rest.slice(1)]);
  } else if (target === 'opencode' || target === 'cursor') {
    runTranslated(target === 'opencode' ? opencodeSpec() : cursorSpec());
  } else {
    fail(`Unknown agent: ${target}. Use codex | opencode | cursor.`);
  }
}

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  INCOMPLETE_NO_FINAL_RESULT,
  capResult,
  finishCursor,
  finishOpencode,
  onCursorEvent,
  onOpencodeEvent,
} from '../shims/agent-shim.mjs';
import { ensureSilkaExcluded } from '../src/silka/state.mjs';
import { missingDepsHint } from '../src/silka/startup-hint.mjs';
import {
  FINISH_IN_TURN_INSTRUCTION,
  readSilkaMark,
  stampPrompt,
  withFinishInTurnInstruction,
} from '../src/silka/mark.mjs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  BRIDGE_INSTRUCTIONS,
  SYNC_RESULT_CEILING_CHARS,
  WAIT_TOOL,
  applySyncResultCeiling,
  createBridgeServer,
  newSessionIds,
  parseWaitArgs,
  performSilkaSend,
  resolveSendAuthor,
  sendToolDescription,
  waitForSessionTerminal,
  withSessionIdResult,
} from '../src/silka/bridge.mjs';
import { createDelegation } from '../src/silka/delegation.mjs';
import { stampForServer } from '../src/silka/delegation-bridge.mjs';
import { createApiDispatcher } from '../src/silka/codemode/api-dispatch.mjs';
import { createHubCallAdapter } from '../src/silka/tasks/hub-call.mjs';
import { buildReviewPrompt } from '../src/silka/review/auto.mjs';
import { agentPrompt } from '../src/silka/tasks/manager.mjs';

// Above every truncation cap that existed on these paths: shim RESULT_LIMIT
// (2000), delegation parseResult raw slice (18000) and summary safeText (1200).
const LONG_TEXT = Array.from(
  { length: 600 },
  (_line, i) => `final answer line ${i} with café symbols and enough bulk to pass every old cap`,
).join('\n');
const SECRET = 'a'.repeat(32);

function assertFinishInstruction(prompt, label) {
  assert.equal(typeof prompt, 'string', `${label}: prompt must be a string`);
  assert.ok(prompt.includes(FINISH_IN_TURN_INSTRUCTION), `${label}: prompt carries the finish-in-turn instruction`);
  assert.match(prompt, /progress-only/i, `${label}: prompt forbids ending progress-only`);
  assert.match(prompt, /last message/i, `${label}: prompt requires the final report as the last message`);
}

test('P0 sync shim: a successful opencode final result is not truncated (byte equality above RESULT_LIMIT)', () => {
  assert.ok(LONG_TEXT.length > 20_000);
  const out = finishOpencode({ errors: [], texts: [LONG_TEXT], session_id: 's' }, '');
  assert.equal(out.is_error, false);
  assert.equal(out.result, LONG_TEXT);
  assert.equal(out.result.includes('recortado'), false);
});

test('P0 sync shim: a successful cursor final result is not truncated (byte equality above RESULT_LIMIT)', () => {
  const state = { acc: '', at: 0, result: LONG_TEXT, session_id: 's', is_error: false };
  const out = finishCursor(state, '', '', '');
  assert.equal(out.is_error, false);
  assert.equal(out.result, LONG_TEXT);
  assert.equal(out.result.includes('recortado'), false);
});

test('P0 sync shim: error results keep the clarified, bounded diagnostic', () => {
  const out = finishOpencode({ errors: ['e'.repeat(5_000)], texts: [], session_id: 's' }, '');
  assert.equal(out.is_error, true);
  assert.ok(out.result.length <= 2_000);
  assert.ok(out.result.endsWith('…(recortado; ver agent_session_logs)'));
});

test('P0 prompt rule: stampPrompt (bridge agent_run/agent_session_create/*_run and delegation stamp) carries it, idempotently', () => {
  const stamped = stampPrompt('do the task', 0, 'claude', SECRET);
  const read = readSilkaMark(stamped, SECRET);
  assertFinishInstruction(read.prompt, 'stampPrompt');
  // A prompt that already carries the instruction is not stamped twice.
  const twice = withFinishInTurnInstruction(withFinishInTurnInstruction('do the task'));
  assert.equal(twice.split(FINISH_IN_TURN_INSTRUCTION).length - 1, 1);
  assertFinishInstruction(twice, 'withFinishInTurnInstruction');
  // The delegation bridge stamps through the same helper.
  const viaBridge = stampForServer({ getClientVersion: () => ({ name: 'claude' }) }, 'delegated task', 1);
  assertFinishInstruction(viaBridge, 'stampForServer');
});

test('P0 prompt rule: the delegation dispatch prompt for a runner carries it', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-p0-prompt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'repo');
  fs.mkdirSync(root);
  let captured = null;
  const api = createDelegation({
    file: path.join(dir, 'ledger.json'),
    launchPollMs: 10,
    launchWaitMs: 250,
    resolveWorkspace: () => root,
    selectAgent: () => ({ agent: 'opencode' }),
    stamp: (prompt) => stampPrompt(prompt, 1, 'claude', SECRET),
    async callHub(name, payload) {
      if (name === 'agent_session_create') {
        captured = payload;
        return { sessionId: 'p0-session-1', agentId: 'opencode', status: 'running' };
      }
      if (name === 'agent_session_status') {
        return { sessionId: 'p0-session-1', agentId: 'opencode', status: 'running', turnCount: 1 };
      }
      throw new Error(`unexpected hub tool ${name}`);
    },
  });
  await api.delegate({
    workspace: 'demo', role: 'implement', task: 'Write the fixture.', acceptance: 'Fixture exists.',
    access: 'read-only', idempotencyKey: 'p0-prompt-1',
  });
  assertFinishInstruction(captured.prompt, 'delegation dispatch');
});

test('P0 prompt rule: Code Mode launch and the task hub adapter carry it to every runner', async () => {
  const hubPrompts = [];
  const dispatch = createApiDispatcher({
    workspace: os.tmpdir(),
    ownTaskId: undefined,
    async callHub(name, payload) {
      assert.equal(name, 'agent_session_create');
      hubPrompts.push(payload.prompt);
      return { content: [{ type: 'text', text: JSON.stringify({ sessionId: 'cm-session-1' }) }] };
    },
    async callBridgeTool() { throw new Error('unused'); },
    listSessions: async () => [],
  });
  await dispatch(['launch'], [{ prompt: 'sync task', agent: 'claude' }, {}]);
  assertFinishInstruction(hubPrompts[0], 'codemode launch');

  const seen = [];
  const callHub = createHubCallAdapter({
    async createSession(agent, prompt) {
      seen.push([agent, prompt]);
      return { sessionId: 'hub-session-1' };
    },
  });
  await callHub('agent_session_create', { agent: 'codex', prompt: 'task via manager', workspace: os.tmpdir() });
  assertFinishInstruction(seen[0][1], 'tasks hub-call adapter');
});

test('P0 prompt rule: in-repo task and review prompt builders carry it', () => {
  assertFinishInstruction(agentPrompt({ title: 'T', deliver: 'D', scope: ['src'], prompt: 'body' }), 'tasks agentPrompt');
  const review = buildReviewPrompt({
    task: { title: 'T', id: 't1' },
    diffText: 'diff',
    workspace: '',
    repoRoot: '',
  });
  assertFinishInstruction(review, 'review/auto buildReviewPrompt');
});

test('P1 async status: silka_delegation_status returns the complete final text beside the truncated summary', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-p1-status-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'repo');
  fs.mkdirSync(root);
  const stored = `${LONG_TEXT}\n\n{"summary":"done","files":[],"tests":[],"blockers":[]}`;
  const api = createDelegation({
    file: path.join(dir, 'ledger.json'),
    launchPollMs: 10,
    launchWaitMs: 250,
    resolveWorkspace: () => root,
    selectAgent: () => ({ agent: 'codex' }),
    stamp: (prompt) => stampPrompt(prompt, 1, 'claude', SECRET),
    async callHub(name) {
      if (name === 'agent_session_create') return { sessionId: 'p1-session-1', agentId: 'codex', status: 'running' };
      if (name === 'agent_session_status') {
        return {
          sessionId: 'p1-session-1', agentId: 'codex', status: 'completed', turnCount: 1,
          supportsFollowUp: true, workspace: root, summary: stored,
        };
      }
      throw new Error(`unexpected hub tool ${name}`);
    },
  });
  await api.delegate({
    workspace: 'demo', role: 'implement', task: 'Write the fixture.', acceptance: 'Fixture exists.',
    access: 'read-only', idempotencyKey: 'p1-status-1',
  });
  const status = await api.status({ sessionId: 'p1-session-1' });
  assert.equal(status.status, 'completed');
  // Compatibility surface kept: the parsed summary stays bounded.
  assert.ok(status.result.summary.length <= 1200);
  // Additive complete surface: byte equality with the stored final text.
  assert.equal(status.finalText, stored);
  assert.equal(status.finalTextComplete, true);
});

async function delegationStatusForSummary(t, summary, key) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-fix2-add2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'repo');
  fs.mkdirSync(root);
  const api = createDelegation({
    file: path.join(dir, 'ledger.json'),
    launchPollMs: 10,
    launchWaitMs: 250,
    resolveWorkspace: () => root,
    selectAgent: () => ({ agent: 'codex' }),
    stamp: (prompt) => stampPrompt(prompt, 1, 'claude', SECRET),
    async callHub(name) {
      if (name === 'agent_session_create') return { sessionId: 'fix2-add2-session', agentId: 'codex', status: 'running' };
      if (name === 'agent_session_status') {
        return {
          sessionId: 'fix2-add2-session', agentId: 'codex', status: 'completed', turnCount: 1,
          supportsFollowUp: true, workspace: root, summary,
        };
      }
      throw new Error(`unexpected hub tool ${name}`);
    },
  });
  await api.delegate({
    workspace: 'demo', role: 'implement', task: 'Write the fixture.', acceptance: 'Fixture exists.',
    access: 'read-only', idempotencyKey: key,
  });
  return api.status({ sessionId: 'fix2-add2-session' });
}

test('MCP-FIX2-ADD2 finalText: redaction changes the text so completeness is false with finalTextRedacted flag', async (t) => {
  const status = await delegationStatusForSummary(t, 'done sk-1234567890abcdef end', 'fix2-add2-secret-1');
  assert.equal(status.finalText, 'done [redactado] end');
  assert.equal(status.finalTextComplete, false);
  assert.equal(status.finalTextRedacted, true);
});

test('MCP-FIX2-ADD2 finalText: clean summary is byte-identical with finalTextComplete true and no redaction flag', async (t) => {
  const status = await delegationStatusForSummary(t, 'plain final answer', 'fix2-add2-clean-1');
  assert.equal(status.finalText, 'plain final answer');
  assert.equal(status.finalTextComplete, true);
  assert.equal(status.finalTextRedacted, undefined);
});

test('audit: followUpMode is a static transport capability, not a running/finished state (fake session transitions)', async (t) => {
  // Evidence, external engine (read-only import, no deliverable change):
  // - adapters/pty.js:15 followUp 'live' (pty_interactive only)
  // - adapters/claude.js:84 followUp 'resume' (claude_stream_json, incl. the
  //   shim-translated opencode/cursor transports this repo configures)
  // - engine/session.js:78 getInfo().followUpMode = adapter capability (static)
  // - engine/session.js:275-302 sendToSession branches on that capability:
  //   'live' requires status running; 'resume' requires NOT running.
  const { SessionManager } = await import('agent-rack/dist/engine/session.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-followup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = 'setTimeout(()=>{console.log(JSON.stringify({type:"result",result:"done",session_id:"conv-1"}))},300)';
  const config = {
    agents: {
      fake: { name: 'Fake', transport: 'claude_stream_json', command: process.execPath, args: ['-e', script] },
    },
    allowedWorkspaces: [dir],
    security: {
      maxConcurrentSessions: 2, sessionRetentionMinutes: 60, maxRetainedSessions: 10,
      defaultTimeoutSeconds: 30, sanitizeEnv: false, maxSessionOutputBytes: 1_000_000,
    },
  };
  const manager = new SessionManager(config);
  t.after(async () => { await manager.shutdown().catch(() => {}); });
  const session = manager.createSession('fake', 'first prompt', dir, undefined, { timeoutSeconds: 30 });
  assert.equal(session.getInfo().status, 'running');
  assert.equal(session.getInfo().followUpMode, 'resume');
  // resume mode refuses a follow-up while the turn is still running.
  assert.throws(() => manager.sendToSession(session.id, 'too early'), /still running/);
  const first = await manager.waitForSession(session.id);
  assert.match(first.summary, /done/);
  assert.equal(session.getInfo().status, 'completed');
  // Capability did not change when the session finished: still 'resume'.
  assert.equal(session.getInfo().followUpMode, 'resume');
  manager.sendToSession(session.id, 'second prompt');
  assert.equal(session.getInfo().status, 'running');
  assert.equal(session.getInfo().turnCount, 2);
  await manager.waitForSession(session.id);
  assert.equal(session.getInfo().status, 'completed');
});

test('audit: which cap bites where — external review fallback caps raw at 20000, the task adapter summary does not cap', async (t) => {
  // External review path only (agent_review tool, kind 'review'):
  // engine/review.js MAX_RAW_FALLBACK_CHARS=20000 caps the parse-failure raw
  // echo in reviewFromResult. Pinned here as audit evidence; fix is external.
  const { extractAndValidateReview } = await import('agent-rack/dist/engine/review.js');
  const reviewFallback = extractAndValidateReview('x'.repeat(25_000));
  assert.equal(reviewFallback.parseError, true);
  assert.ok(reviewFallback.summary.length < 25_000);
  assert.match(reviewFallback.summary, /\[truncated \d+ more characters\]/);

  // Task sync path (agent_run / *_run via waitForSession): the
  // claude_stream_json adapter formatResponse applies no length cap, so a
  // 25000-char final result comes back complete in the summary.
  const { SessionManager } = await import('agent-rack/dist/engine/session.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-sync-engine-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = 'console.log(JSON.stringify({type:"result",result:"y".repeat(25000),session_id:"conv-9"}))';
  const manager = new SessionManager({
    agents: { fake: { name: 'Fake', transport: 'claude_stream_json', command: process.execPath, args: ['-e', script] } },
    allowedWorkspaces: [dir],
    security: {
      maxConcurrentSessions: 2, sessionRetentionMinutes: 60, maxRetainedSessions: 10,
      defaultTimeoutSeconds: 30, sanitizeEnv: false, maxSessionOutputBytes: 5_000_000,
    },
  });
  t.after(async () => { await manager.shutdown().catch(() => {}); });
  const session = manager.createSession('fake', 'long answer please', dir, undefined, { timeoutSeconds: 30 });
  const result = await manager.waitForSession(session.id);
  assert.equal(result.summary, 'y'.repeat(25_000));
});

test('P0-instructions: the bridge initialize handshake carries the client contract (one assertion per rule)', async (t) => {
  assert.equal(typeof BRIDGE_INSTRUCTIONS, 'string');
  assert.ok(BRIDGE_INSTRUCTIONS.length > 0 && BRIDGE_INSTRUCTIONS.length < 3000, 'instructions stay concise');
  const server = createBridgeServer();
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'instructions-test', version: '0.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  const instructions = client.getInstructions();
  assert.equal(typeof instructions, 'string');
  // Rule 1: synchronous results are complete below the stated bridge ceiling;
  // above it the pointer, flag and original length are stated exactly.
  assert.match(instructions, /complete final answer up to a 40,000-character ceiling/);
  assert.match(instructions, /byte-for-byte/);
  assert.match(instructions, /agent_session_logs\(\{sessionId:"<id>"\}\)/);
  assert.match(instructions, /original length/);
  assert.match(instructions, /truncated:true/);
  assert.doesNotMatch(instructions, /uncapped/);
  assert.match(instructions, /5,000,000/);
  assert.match(instructions, /20,000-char/);
  // Rule 2: no async completion notification; coarse status checks only.
  assert.match(instructions, /NO completion notification/);
  assert.match(instructions, /agent_session_wait/);
  assert.match(instructions, /coarse intervals/);
  assert.match(instructions, /never tight polling/);
  // Rule 3: verified followUpMode semantics (static per transport).
  assert.match(instructions, /'live' \(pty agents\) accepts agent_session_send only while running/);
  assert.match(instructions, /'resume' \(claude\/codex\/shim-opencode\/cursor\) accepts it only after the turn finished/);
  assert.match(instructions, /'none' cannot continue/);
  // Rule 4: incomplete final (progress preserved, count stated) -> one
  // follow-up, not status polling.
  assert.match(instructions, /marked incomplete/);
  assert.match(instructions, /preserved last progress text and tool-call count/);
  assert.match(instructions, /one follow-up asking for the complete final report instead of polling/);
});

// ---- P0-A: shim final-answer detection -------------------------------------

function shimState() {
  return {
    calls: new Set(), texts: [], errors: [], session_id: undefined, result: undefined,
    is_error: false, acc: '', at: 0, last: '', model: '',
  };
}
const ocText = (text) => ({ type: 'text', part: { text } });
const ocTool = (id) => ({ type: 'tool_use', part: { id, tool: 'read', state: { status: 'completed', input: { filePath: 'a.txt' } } } });

test('P0-A opencode sequence (text, tools, text): final answer is the post-tool text, unchanged', () => {
  const state = shimState();
  onOpencodeEvent(ocText('working on it'), state);
  onOpencodeEvent(ocTool('c1'), state);
  onOpencodeEvent(ocText('the final answer'), state);
  const out = finishOpencode(state, '');
  assert.equal(out.is_error, false);
  assert.equal(out.result, 'the final answer');
});

test('MCP-FIX2 opencode sequence (text, tools): incomplete preserves progress verbatim with marker and count, not a hard error', () => {
  const state = shimState();
  state.session_id = 'oc-session-1';
  onOpencodeEvent(ocText('let me check that file'), state);
  onOpencodeEvent(ocTool('c1'), state);
  onOpencodeEvent(ocTool('c2'), state);
  const out = finishOpencode(state, '');
  // Tools ran: work may exist in the worktree, so incomplete is not a hard error.
  assert.equal(out.is_error, false);
  assert.ok(out.result.startsWith(`${INCOMPLETE_NO_FINAL_RESULT} Tool calls run: 2.`), out.result);
  // The worker's last progress text survives verbatim after the marker line.
  assert.ok(out.result.endsWith('let me check that file'), out.result);
  assert.equal(out.session_id, 'oc-session-1');
});

test('MCP-FIX2 opencode sequence (tools, no text at all): incomplete with count and no fabricated prose', () => {
  const state = shimState();
  onOpencodeEvent(ocTool('c1'), state);
  const out = finishOpencode(state, '');
  assert.equal(out.is_error, false);
  assert.equal(out.result, `${INCOMPLETE_NO_FINAL_RESULT} Tool calls run: 1.`);
  assert.equal(out.result.includes('did not return text'), false);
});

test('P0-A opencode sequence (tools, text) and (text only): normal paths unchanged', () => {
  const a = shimState();
  onOpencodeEvent(ocTool('c1'), a);
  onOpencodeEvent(ocText('done after tools'), a);
  assert.equal(finishOpencode(a, '').result, 'done after tools');
  const b = shimState();
  onOpencodeEvent(ocText('plain answer'), b);
  const outB = finishOpencode(b, '');
  assert.equal(outB.is_error, false);
  assert.equal(outB.result, 'plain answer');
});

test('MCP-FIX2 cursor sequences: post-tool text and explicit result events stay final; pre-tool only is typed incomplete with preserved progress', () => {
  const progressOnly = shimState();
  onCursorEvent({ type: 'assistant', text: 'checking now' }, progressOnly);
  onCursorEvent({ type: 'tool_call', call_id: 'k1', name: 'read', input: { path: 'a.txt' } }, progressOnly);
  const incomplete = finishCursor(progressOnly, '', '', '');
  assert.equal(incomplete.is_error, false);
  assert.ok(incomplete.result.startsWith(`${INCOMPLETE_NO_FINAL_RESULT} Tool calls run: 1.`), incomplete.result);
  assert.ok(incomplete.result.endsWith('checking now'), incomplete.result);

  const afterTool = shimState();
  onCursorEvent({ type: 'tool_call', call_id: 'k2', name: 'read', input: { path: 'a.txt' } }, afterTool);
  onCursorEvent({ type: 'assistant', text: 'final cursor answer' }, afterTool);
  const ok = finishCursor(afterTool, '', '', '');
  assert.equal(ok.is_error, false);
  assert.equal(ok.result, 'final cursor answer');

  const explicit = shimState();
  onCursorEvent({ type: 'assistant', text: 'checking' }, explicit);
  onCursorEvent({ type: 'tool_call', call_id: 'k3', name: 'read', input: { path: 'a.txt' } }, explicit);
  onCursorEvent({ type: 'result', result: 'explicit final' }, explicit);
  assert.equal(finishCursor(explicit, '', '', '').result, 'explicit final');
});

test('MCP-FIX2 cursor sequence (tools, no text at all): incomplete with count and no fabricated prose', () => {
  const state = shimState();
  onCursorEvent({ type: 'tool_call', call_id: 'k1', name: 'read', input: { path: 'a.txt' } }, state);
  const out = finishCursor(state, '', '', '');
  assert.equal(out.is_error, false);
  assert.equal(out.result, `${INCOMPLETE_NO_FINAL_RESULT} Tool calls run: 1.`);
  assert.equal(out.result.includes('did not return JSON'), false);
});

test('MCP-FIX2 cursor sequence (progress text, zero counted tool calls): error with marker, count and preserved progress', () => {
  // A tool event with no id and no activity line still ends the final-answer
  // window (sequencing), but no tool call is counted: nothing demonstrably ran.
  const state = shimState();
  onCursorEvent({ type: 'assistant', text: 'about to look' }, state);
  onCursorEvent({ type: 'tool_call', name: 'tool', input: {} }, state);
  const out = finishCursor(state, '', '', '');
  assert.equal(out.is_error, true);
  assert.ok(out.result.startsWith(`${INCOMPLETE_NO_FINAL_RESULT} Tool calls run: 0.`), out.result);
  assert.ok(out.result.endsWith('about to look'), out.result);
});

test('MCP-FIX2 opencode sequence (tools, text): success path stays byte-identical, no marker appended', () => {
  const state = shimState();
  onOpencodeEvent(ocText('working'), state);
  onOpencodeEvent(ocTool('c1'), state);
  onOpencodeEvent(ocText('the final answer'), state);
  const out = finishOpencode(state, '');
  assert.equal(out.is_error, false);
  assert.equal(out.result, 'the final answer');
});

// ---- MCP-FIX2 Addition 1: disjoint multi-part finals join plainly -------------

test('MCP-FIX2-ADD1 opencode multi-part post-tool final: plain concatenation of post-tool texts, pre-tool narration excluded', () => {
  const state = shimState();
  onOpencodeEvent(ocText('working narration '), state);
  onOpencodeEvent(ocTool('c1'), state);
  onOpencodeEvent(ocText('Part one of final. '), state);
  onOpencodeEvent(ocText('Part two of final.'), state);
  const out = finishOpencode(state, '');
  assert.equal(out.is_error, false);
  assert.equal(out.result, 'Part one of final. Part two of final.');
});

test('MCP-FIX2-ADD1 opencode multi-part text-only final: all parts joined plainly, single-part unchanged', () => {
  const state = shimState();
  onOpencodeEvent(ocText('Part one. '), state);
  onOpencodeEvent(ocText('Part two.'), state);
  const out = finishOpencode(state, '');
  assert.equal(out.is_error, false);
  assert.equal(out.result, 'Part one. Part two.');
});

test('MCP-FIX2-ADD1 cursor accumulated multi-part post-tool final: post-tool segment only, plainly joined', () => {
  const state = shimState();
  onCursorEvent({ type: 'assistant', text: 'checking ' }, state);
  onCursorEvent({ type: 'tool_call', call_id: 'k1', name: 'read', input: { path: 'a.txt' } }, state);
  onCursorEvent({ type: 'assistant', text: 'checking Part one of final. ' }, state);
  onCursorEvent({ type: 'assistant', text: 'checking Part one of final. Part two of final.' }, state);
  const out = finishCursor(state, '', '', '');
  assert.equal(out.is_error, false);
  assert.equal(out.result, 'Part one of final. Part two of final.');
});

test('MCP-FIX2-ADD1 opencode incomplete: preserved progress is the joined pre-tool texts', () => {
  const state = shimState();
  onOpencodeEvent(ocText('first progress. '), state);
  onOpencodeEvent(ocText('second progress.'), state);
  onOpencodeEvent(ocTool('c1'), state);
  const out = finishOpencode(state, '');
  assert.equal(out.is_error, false);
  assert.ok(out.result.startsWith(`${INCOMPLETE_NO_FINAL_RESULT} Tool calls run: 1.`), out.result);
  assert.ok(out.result.endsWith('first progress. second progress.'), out.result);
});

// ---- P0-B: truncation pointer + sync sessionId surfacing --------------------

test('P0-B capped error diagnostics name the real retrieval tool (no fake session id from the shim)', () => {
  assert.ok(capResult('e'.repeat(5_000)).endsWith('…(recortado; ver agent_session_logs)'));
  const out = finishOpencode({ errors: ['e'.repeat(5_000)], texts: [], session_id: 'oc-9' }, '');
  assert.match(out.result, /agent_session_logs/);
});

test('P0-B sync bridge results surface the hub sessionId additively, text untouched', () => {
  const before = new Set(['old-session']);
  const sessions = [{ sessionId: 'old-session' }, { sessionId: '0388e003-1234-5678-abcd-000000000001' }];
  assert.deepEqual(newSessionIds(before, sessions), ['0388e003-1234-5678-abcd-000000000001']);
  const hubResult = { content: [{ type: 'text', text: 'the complete answer' }] };
  const enriched = withSessionIdResult(hubResult, '0388e003-1234-5678-abcd-000000000001');
  assert.equal(enriched.content[0].text, 'the complete answer');
  assert.equal(enriched.structuredContent.sessionId, '0388e003-1234-5678-abcd-000000000001');
});

// ---- MCP-FIX2 Item 1: honest sync-result ceiling at the bridge seam ----------

const CEILING_SESSION_ID = '0388e003-1234-5678-abcd-000000000001';

test('MCP-FIX2 ceiling: result above the ceiling is truncated with pointer, flag, sessionId and original length; prefix is a true prefix', () => {
  const full = `${'final-answer-line\n'.repeat(3000)}TAIL-MARKER`;
  assert.ok(full.length > SYNC_RESULT_CEILING_CHARS, `fixture ${full.length} must exceed ceiling ${SYNC_RESULT_CEILING_CHARS}`);
  const hubResult = withSessionIdResult({ content: [{ type: 'text', text: full }] }, CEILING_SESSION_ID);
  const out = applySyncResultCeiling(hubResult, CEILING_SESSION_ID);
  const text = out.content.find((item) => item.type === 'text')?.text ?? '';
  assert.ok(text.length <= SYNC_RESULT_CEILING_CHARS, `truncated text ${text.length} fits the ceiling`);
  assert.match(text, /truncated at the \d+-character ceiling/);
  assert.ok(text.includes(`agent_session_logs({sessionId:"${CEILING_SESSION_ID}"})`), text.slice(-300));
  assert.ok(text.includes(`original length ${full.length} characters`), text.slice(-300));
  assert.equal(out.structuredContent.truncated, true);
  assert.equal(out.structuredContent.originalLength, full.length);
  assert.equal(out.structuredContent.sessionId, CEILING_SESSION_ID);
  const prefix = text.split('\n\n[')[0];
  assert.ok(prefix.length > 0 && prefix.length < full.length);
  assert.ok(full.startsWith(prefix), 'truncated prefix is a true prefix of the full text');
  assert.equal(text.includes('TAIL-MARKER'), false);
});

test('MCP-FIX2 ceiling: result exactly at the ceiling is complete with no pointer', () => {
  const full = 'y'.repeat(SYNC_RESULT_CEILING_CHARS);
  const hubResult = withSessionIdResult({ content: [{ type: 'text', text: full }] }, CEILING_SESSION_ID);
  const out = applySyncResultCeiling(hubResult, CEILING_SESSION_ID);
  assert.deepEqual(out, hubResult);
  assert.equal(out.content[0].text, full);
  assert.equal(out.structuredContent?.truncated, undefined);
});

test('MCP-FIX2 ceiling: result below the ceiling is byte-for-byte unchanged', () => {
  const hubResult = withSessionIdResult({ content: [{ type: 'text', text: 'a short complete answer' }] }, CEILING_SESSION_ID);
  assert.deepEqual(applySyncResultCeiling(hubResult, CEILING_SESSION_ID), hubResult);
});

test('MCP-FIX2 ceiling: error results are unchanged even above the ceiling', () => {
  const hubResult = { content: [{ type: 'text', text: 'e'.repeat(SYNC_RESULT_CEILING_CHARS + 5_000) }], isError: true };
  assert.deepEqual(applySyncResultCeiling(hubResult, CEILING_SESSION_ID), hubResult);
});

// ---- P1-A: agent_session_wait ----------------------------------------------

test('P1-A wait: completes-before-timeout returns terminal promptly; still-running returns at timeout', async () => {
  let calls = 0;
  const completes = await waitForSessionTerminal({
    sessionId: 's1', timeoutSeconds: 5, pollMs: 5,
    fetchStatus: async () => {
      calls += 1;
      return calls < 3
        ? { sessionId: 's1', status: 'running' }
        : { sessionId: 's1', status: 'completed', summary: 'done' };
    },
  });
  assert.equal(completes.outcome, 'terminal');
  assert.equal(completes.info.status, 'completed');
  assert.equal(completes.info.summary, 'done');

  const timedOut = await waitForSessionTerminal({
    sessionId: 's2', timeoutSeconds: 0.05, pollMs: 5,
    fetchStatus: async () => ({ sessionId: 's2', status: 'running' }),
  });
  assert.equal(timedOut.outcome, 'timeout');
  assert.equal(timedOut.info.status, 'running');
  assert.ok(timedOut.elapsedMs >= 40);
});

test('P1-A wait: unknown session is a typed error quickly; two concurrent waits both resolve', async () => {
  await assert.rejects(
    waitForSessionTerminal({
      sessionId: 'nope', timeoutSeconds: 5, pollMs: 5,
      fetchStatus: async () => { throw new Error("Session 'nope' not found."); },
    }),
    (err) => err.code === 'E_NOT_FOUND',
  );
  const fetchStatus = async () => ({ sessionId: 's3', status: 'failed' });
  const [a, b] = await Promise.all([
    waitForSessionTerminal({ sessionId: 's3', timeoutSeconds: 5, pollMs: 5, fetchStatus }),
    waitForSessionTerminal({ sessionId: 's3', timeoutSeconds: 5, pollMs: 5, fetchStatus }),
  ]);
  assert.equal(a.info.status, 'failed');
  assert.equal(b.info.status, 'failed');
});

test('P1-A wait args: closed shape, sessionId required, timeout clamped and stated', () => {
  assert.deepEqual(parseWaitArgs({ sessionId: 'abc-123' }), { sessionId: 'abc-123', timeoutSeconds: 60 });
  assert.equal(parseWaitArgs({ sessionId: 'abc-123', timeoutSeconds: 99999 }).timeoutSeconds, 600);
  assert.equal(parseWaitArgs({ sessionId: 'abc-123', timeoutSeconds: -5 }).timeoutSeconds, 0);
  assert.throws(() => parseWaitArgs({}), (err) => err.code === 'E_INPUT');
  assert.throws(() => parseWaitArgs({ sessionId: 'abc-123', bogus: 1 }), (err) => err.code === 'E_INPUT');
  assert.equal(WAIT_TOOL.name, 'agent_session_wait');
  assert.deepEqual(WAIT_TOOL.inputSchema.required, ['sessionId']);
});

// ---- P1-B: agent_session_send description at the bridge seam ----------------

test('P1-B send description: shim-opencode is resume-delivered, live only for pty agents, no opencode-live claim', () => {
  const description = sendToolDescription();
  assert.match(description, /resume/);
  assert.match(description, /opencode via the Silka shim \(claude_stream_json\) is resume-delivered/);
  assert.match(description, /pty/);
  assert.doesNotMatch(description, /"live" \(opencode\)/);
  assert.doesNotMatch(description, /opencode\) writes to the still-running/);
});

// ---- P1-C: .git/info/exclude maintenance ------------------------------------

test('P1-C exclude: tasks write adds .silka/ once, second write does not duplicate, status stays clean', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-exclude-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  git('add', 'a.txt');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  assert.equal(ensureSilkaExcluded(dir), true);
  assert.equal(ensureSilkaExcluded(dir), true);
  const exclude = fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8');
  assert.equal((exclude.match(/^\.silka\/$/gm) || []).length, 1);
  fs.mkdirSync(path.join(dir, '.silka'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.silka', 'tasks.json'), '{}\n');
  assert.equal(git('status', '--porcelain'), '');
});

test('P1-C exclude: linked worktree resolves the common git dir; non-git workspace is a silent no-op', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-exclude-wt-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'fixture@example.invalid');
  git(dir, 'config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  git(dir, 'add', 'a.txt');
  git(dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  const wt = path.join(dir, 'linked');
  git(dir, 'worktree', 'add', '-q', wt, 'HEAD');
  assert.equal(ensureSilkaExcluded(wt), true);
  const commonExclude = fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8');
  assert.match(commonExclude, /^\.silka\/$/m);

  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-exclude-plain-'));
  t.after(() => fs.rmSync(plain, { recursive: true, force: true }));
  assert.equal(ensureSilkaExcluded(plain), false);
  assert.equal(fs.existsSync(path.join(plain, '.git')), false);
});

// ---- P1-D: author label consistency -----------------------------------------

test('P1-D author: a follow-up on an existing session records the creation author, not the tú fallback', () => {
  const origins = { 'sess-1': { from: 'claude', depth: 0 } };
  assert.equal(resolveSendAuthor({ from: 'tú', sessionId: 'sess-1', origins }), 'claude');
  assert.equal(resolveSendAuthor({ from: 'codex', sessionId: 'sess-1', origins }), 'codex');
  assert.equal(resolveSendAuthor({ from: 'tú', sessionId: 'unknown-1', origins }), 'tú');

  // Create + send sequence: both turns stamped from the same resolved author.
  const created = readSilkaMark(stampPrompt('first task', 0, 'claude-code', SECRET), SECRET);
  assert.equal(created.from, 'claude');
  const sentAuthor = resolveSendAuthor({ from: 'tú', sessionId: 'sess-1', origins });
  const followed = readSilkaMark(stampPrompt('follow-up please', 0, sentAuthor, SECRET), SECRET);
  assert.equal(followed.from, created.from);
});

test('P1-D author: performSilkaSend records the session author when the caller fell back to tú', () => {
  const session = { sessionId: 'sess-2', status: 'completed', workspace: os.tmpdir(), agentId: 'codex' };
  const result = performSilkaSend({
    from: 'tú', manager: true, session,
    origins: { 'sess-2': { from: 'claude', depth: 0 } },
    text: 'continue please', now: false,
  });
  assert.equal(result.item.author, 'claude');
});

// ---- P2: startup missing-dependencies hint -----------------------------------

test('P2 startup hint: ERR_MODULE_NOT_FOUND formats one npm install line; other errors get none', () => {
  const hint = missingDepsHint(Object.assign(
    new Error("Cannot find package 'agent-rack' imported from C:/x/bridge.mjs"),
    { code: 'ERR_MODULE_NOT_FOUND' },
  ));
  assert.match(hint, /npm install/);
  assert.match(hint, /agent-rack/);
  assert.equal(missingDepsHint(new Error('boom')), null);
});

test('P2 startup hint: spawned cli bridge with deps masked prints the hint instead of a bare crash', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-nodeps-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const srcDir = path.join(dir, 'silka');
  const repoSilka = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'silka');
  fs.cpSync(repoSilka, srcDir, { recursive: true });
  const env = { ...process.env };
  delete env.NODE_PATH;
  const run = spawnSync(process.execPath, [path.join(srcDir, 'cli.mjs'), 'bridge'], {
    cwd: dir, encoding: 'utf8', timeout: 20_000, env,
  });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /npm install/);
});

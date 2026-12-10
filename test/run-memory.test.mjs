// Run-scoped shared memory (SHARED-MEMORY slice): facts live in the existing
// per-workspace memory store (.silka/decisions.jsonl via memory.mjs); a
// `memory` index table inside persistent-runs maps factId -> provenance.
// These tests pin: write+lexical search with provenance and project
// isolation (T1), provenance roundtrip to receipt evidence (T2), idempotent
// deterministic summarization + supersession (T3), forgetting safety for
// receipt-cited facts (T4), honest dangling reporting across the two-store
// crash window (T5), and fail-closed behavior against a broken ledger with
// the mission supervisor surviving memory loss (T6).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { addMemory, readMemory } from '../src/silka/memory.mjs';
import { createMissionSupervisor, expectedFollowupId } from '../src/silka/mission-supervisor.mjs';
import { createRunTools } from '../src/silka/run-connector.mjs';
import { registerDelegationTools } from '../src/silka/delegation-bridge.mjs';

const projectSessionId = '00000000-0000-4000-8000-000000000001';
const sessionId = 'session-0001';
const wrongProject = '00000000-0000-4000-8000-000000000003';
const missingRun = '00000000-0000-4000-8000-000000000004';
const check = (code) => ({ code });

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-runmem-store-'));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-runmem-ws-'));
  t.after(() => {
    fs.rmSync(directory, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  });
  let current = { sessionId, turn: 1, status: 'running' };
  let tick = 0;
  const workspaces = new Map([[projectSessionId, workspace]]);
  const make = (project = projectSessionId, actor = 'fixture-agent') => createPersistentRuns({
    directory, actor,
    now: () => new Date(Date.UTC(2026, 0, 1) + (tick++) * 1000).toISOString(),
    authorize(id) {
      if (id !== project) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
    },
    memoryWorkspaceFor: (id) => workspaces.get(id),
    async observe(id, sid) {
      assert.equal(id, project);
      assert.equal(sid, sessionId);
      return current;
    },
  });
  return { make, directory, workspace, set: (o) => { current = { sessionId, ...o }; } };
}

async function terminalReceipt(runs, runId, set) {
  set({ turn: 1, status: 'completed', evidence: { observed: { exitCode: 0 } } });
  const result = await runs.observe({ runId, projectSessionId, sessionId, turn: 1 });
  assert.equal(result.state, 'terminal');
  return result.eventId;
}

function parkLedger(workspace) {
  // Mirror of memory-boundary fixtures: a directory at the ledger path makes
  // reads return empty and appends fail, without mocking disk I/O.
  const ledger = path.join(workspace, '.silka', 'decisions.jsonl');
  const parked = ledger + '.parked';
  const before = fs.readFileSync(ledger);
  fs.renameSync(ledger, parked);
  fs.mkdirSync(ledger);
  return {
    restore() {
      assert.deepEqual(fs.readdirSync(ledger), []);
      fs.rmdirSync(ledger);
      fs.renameSync(parked, ledger);
      assert.deepEqual(fs.readFileSync(ledger), before);
    },
  };
}

test('T1 write+search: interleaved runs rank by token overlap, provenance intact, foreign project invisible', async (t) => {
  const { make } = fixture(t);
  const runs = make();
  const runA = runs.open({ projectSessionId }).runId;
  const runB = runs.open({ projectSessionId }).runId;
  const eventA = runs.send({ runId: runA, text: 'start alpha work' }).eventId;
  const eventB = runs.send({ runId: runB, text: 'start beta work' }).eventId;

  const f1 = runs.writeMemory({ runId: runA, eventId: eventA, text: 'alpha deployment uses blue green rollout' }, 'write-1');
  const f2 = runs.writeMemory({ runId: runB, eventId: eventB, text: 'alpha rollback uses manual checkpoint' });
  const f3 = runs.writeMemory({ runId: runA, text: 'unrelated cooking notes for lunch menu' });
  const f4 = runs.writeMemory({ runId: runA, text: 'alpha special agent fact', actor: 'opencode' });
  assert.equal(f1.kind, 'fact');
  assert.equal(f1.eventId, eventA);
  assert.equal(f1.projectSessionId, projectSessionId);
  // Operation-id replay returns the same fact without duplicating it.
  const replay = runs.writeMemory({ runId: runA, eventId: eventA, text: 'alpha deployment uses blue green rollout' }, 'write-1');
  assert.equal(replay.factId, f1.factId);
  assert.equal(replay.replayed, true);

  const hits = runs.searchMemory({ query: 'alpha deployment rollout', projectSessionId });
  assert.equal(hits.state, 'found');
  assert.deepEqual(hits.dangling, []);
  // f1 matches 3/3 tokens; f4 and f2 match 1/3 ('alpha'), f4 newer first.
  assert.deepEqual(hits.items.map((i) => i.factId), [f1.factId, f4.factId, f2.factId]);
  assert.ok(hits.items[0].score > hits.items[1].score);
  assert.equal(hits.items[1].score, hits.items[2].score);
  assert.ok(!hits.items.some((i) => i.factId === f3.factId), 'zero-overlap fact is excluded');
  const [top] = hits.items;
  assert.equal(top.provenance.runId, runA);
  assert.equal(top.provenance.eventId, eventA);
  assert.equal(top.provenance.projectSessionId, projectSessionId);
  assert.equal(top.provenance.actor, 'fixture-agent');
  assert.equal(top.provenance.scope, 'fixture-agent');
  assert.ok(top.provenance.at);

  // Run filter narrows to one run; actor scope filter narrows to that agent.
  assert.deepEqual(
    runs.searchMemory({ query: 'alpha deployment rollout', runId: runB }).items.map((i) => i.factId),
    [f2.factId]);
  assert.deepEqual(
    runs.searchMemory({ query: 'alpha', scope: 'opencode' }).items.map((i) => i.factId),
    [f4.factId]);

  // Foreign project: evidence-style unavailable, never a leak and never a hit.
  const foreign = make(wrongProject);
  assert.deepEqual(foreign.searchMemory({ query: 'alpha', projectSessionId }),
    { state: 'unavailable', items: [], dangling: [] });
  assert.deepEqual(foreign.searchMemory({ query: 'alpha', runId: runA }),
    { state: 'unavailable', items: [], dangling: [] });
  assert.deepEqual(runs.searchMemory({ query: 'alpha', projectSessionId: wrongProject }),
    { state: 'unavailable', items: [], dangling: [] });
  assert.deepEqual(runs.searchMemory({ query: 'alpha', runId: missingRun }),
    { state: 'unavailable', items: [], dangling: [] });
  assert.deepEqual(foreign.searchMemory({ query: 'alpha' }).items, [],
    'unscoped search skips unauthorized index rows');
  assert.equal(foreign.getMemory({ factId: f1.factId }).state, 'unavailable');
  assert.throws(() => foreign.writeMemory({ runId: runA, text: 'alpha foreign write' }), check('E_NOT_FOUND'));
});

test('T2 provenance roundtrip: a receipt-cited fact resolves back to inbox + evidence', async (t) => {
  const { make, workspace, set } = fixture(t);
  const runs = make();
  const { runId } = runs.open({ projectSessionId });
  const receiptId = await terminalReceipt(runs, runId, set);

  const written = runs.writeMemory({ runId, eventId: receiptId, text: 'alpha receipt exit zero verified' });
  const [hit] = runs.searchMemory({ query: 'alpha receipt', runId }).items;
  assert.equal(hit.factId, written.factId);
  assert.equal(hit.provenance.eventId, receiptId);
  assert.equal(hit.provenance.runId, runId);

  // The cited event resolves in both the run inbox and evidence reads.
  assert.ok(runs.inbox({ runId }).items.some((item) => item.eventId === receiptId));
  const evidence = runs.evidence({ eventId: receiptId });
  assert.equal(evidence.state, 'found');
  assert.equal(evidence.execution.binding.sessionId, sessionId);

  // The underlying memory row carries the same provenance in its source ref.
  const entry = readMemory(workspace).find((e) => e.id === written.factId);
  assert.ok(entry, 'fact landed in the existing memory store');
  assert.match(entry.source, /^run-memory:v1:/);
  assert.ok(entry.source.includes(`run=${runId}`));
  assert.ok(entry.source.includes(`project=${projectSessionId}`));
  assert.ok(entry.source.includes(`event=${receiptId}`));
  assert.ok(entry.source.includes('actor=fixture-agent'));

  const got = runs.getMemory({ factId: written.factId });
  assert.equal(got.state, 'found');
  assert.equal(got.fact.text, 'alpha receipt exit zero verified');
  assert.equal(got.fact.provenance.eventId, receiptId);
});

test('T3 summarization is deterministic and idempotent; re-summary supersedes the old one', async (t) => {
  const { make, set } = fixture(t);
  const runs = make();
  const { runId } = runs.open({ projectSessionId });
  runs.send({ runId, text: 'alpha mission kickoff note' });
  const receiptId = await terminalReceipt(runs, runId, set);
  const decision = runs.acceptDecision({
    runId, eventId: receiptId, commentId: 41,
    draftSha256: 'a'.repeat(64), criterion: 'Accept the alpha rollout checkpoint.',
  });

  const s1 = runs.summarizeRun(runId);
  assert.equal(s1.kind, 'summary');
  assert.equal(s1.created, true);
  assert.equal(s1.supersededFactId, null);
  assert.ok(s1.textBytes <= 1024, `summary is ${s1.textBytes} bytes`);
  assert.ok(s1.sourceEventIds.includes(receiptId));
  assert.ok(s1.sourceEventIds.includes(decision.eventId));
  assert.match(s1.stateHash, /^[0-9a-f]{64}$/);

  const s1again = runs.summarizeRun({ runId });
  assert.equal(s1again.factId, s1.factId, 'unchanged run re-summarizes to the same fact');
  assert.equal(s1again.created, false);
  const summaries = () => runs.searchMemory({ query: 'receipts', runId, includeSuperseded: true })
    .items.filter((i) => i.kind === 'summary');
  assert.equal(summaries().length, 1);
  const s1fact = runs.getMemory({ factId: s1.factId });
  assert.equal(s1fact.state, 'found');
  assert.ok(Buffer.byteLength(s1fact.fact.text, 'utf8') <= 1024);
  assert.match(s1fact.fact.text, /Accept the alpha rollout checkpoint\./);

  // A new event changes the state hash: the new summary supersedes the old.
  runs.send({ runId, text: 'alpha after-summary note' });
  const s2 = runs.summarizeRun(runId);
  assert.equal(s2.created, true);
  assert.notEqual(s2.factId, s1.factId);
  assert.equal(s2.supersededFactId, s1.factId);

  const defaultSummaries = runs.searchMemory({ query: 'receipts', runId }).items
    .filter((i) => i.kind === 'summary');
  assert.deepEqual(defaultSummaries.map((i) => i.factId), [s2.factId],
    'superseded summary is excluded by default');
  const withSuperseded = summaries();
  assert.equal(withSuperseded.length, 2);
  const old = withSuperseded.find((i) => i.factId === s1.factId);
  assert.equal(old.superseded, true);
  assert.equal(old.supersededBy, s2.factId);
  assert.equal(runs.getMemory({ factId: s1.factId }).fact.supersededBy, s2.factId,
    'superseded summary stays fetchable by id');
});

test('T4 forgetting safety: superseding a receipt-cited fact keeps it resolvable by id', async (t) => {
  const { make, workspace, set } = fixture(t);
  const runs = make();
  const { runId } = runs.open({ projectSessionId });
  const receiptId = await terminalReceipt(runs, runId, set);

  const old = runs.writeMemory({ runId, eventId: receiptId, text: 'alpha cited fact from receipt' });
  const newer = runs.writeMemory({ runId, text: 'alpha newer fact replaces cited' });
  const marked = runs.supersedeMemory({ factId: old.factId, supersededBy: newer.factId });
  assert.deepEqual(
    { superseded: marked.superseded, alreadySuperseded: marked.alreadySuperseded },
    { superseded: true, alreadySuperseded: false });
  const replay = runs.supersedeMemory({ factId: old.factId, supersededBy: newer.factId });
  assert.equal(replay.alreadySuperseded, true);
  const third = runs.writeMemory({ runId, text: 'alpha third fact' });
  assert.throws(() => runs.supersedeMemory({ factId: old.factId, supersededBy: third.factId }),
    check('E_CONFLICT'));

  assert.ok(!runs.searchMemory({ query: 'alpha cited', runId }).items
    .some((i) => i.factId === old.factId), 'default search excludes the superseded fact');
  const included = runs.searchMemory({ query: 'alpha cited', runId, includeSuperseded: true }).items;
  const oldHit = included.find((i) => i.factId === old.factId);
  assert.ok(oldHit);
  assert.equal(oldHit.supersededBy, newer.factId);

  // Still resolvable by id everywhere: run-memory fetch, evidence, raw store.
  const got = runs.getMemory({ factId: old.factId });
  assert.equal(got.state, 'found');
  assert.equal(got.fact.text, 'alpha cited fact from receipt');
  assert.equal(got.fact.provenance.eventId, receiptId);
  assert.equal(runs.evidence({ eventId: receiptId }).state, 'found');
  const stored = readMemory(workspace).find((e) => e.id === old.factId);
  assert.equal(stored.status, 'reemplazada');
  assert.equal(stored.replacedBy, newer.factId);

  assert.throws(() => make(wrongProject).supersedeMemory({ factId: old.factId, supersededBy: newer.factId }),
    check('E_NOT_FOUND'));
});

test('T5 crash window: fact landed without index and index without fact both report dangling', (t) => {
  const { make, workspace } = fixture(t);
  const runs = make();
  const { runId } = runs.open({ projectSessionId });
  const eventId = runs.send({ runId, text: 'alpha crash window seed' }).eventId;

  // Direction 1 (index row, fact write lost): remove the fact row directly.
  const lost = runs.writeMemory({ runId, eventId, text: 'alpha lost fact row' });
  const ledgerFile = path.join(workspace, '.silka', 'decisions.jsonl');
  const kept = fs.readFileSync(ledgerFile, 'utf8').split(/\r?\n/)
    .filter((line) => !line || JSON.parse(line).id !== lost.factId);
  fs.writeFileSync(ledgerFile, kept.join('\n'));

  let result = runs.searchMemory({ query: 'alpha lost', projectSessionId });
  assert.ok(!result.items.some((i) => i.factId === lost.factId));
  assert.deepEqual(result.dangling, [{
    factId: lost.factId, kind: 'index-without-fact', runId,
    projectSessionId, eventId,
  }]);
  assert.deepEqual(runs.getMemory({ factId: lost.factId }),
    { state: 'dangling', factId: lost.factId, kind: 'index-without-fact' });

  // Direction 2 (fact landed, index commit lost): append directly to the
  // memory store with a valid run-memory source ref, as a crashed write
  // between the two stores would leave behind.
  const source = `run-memory:v1:run=${runId}:project=${projectSessionId}:event=${eventId}`
    + ':actor=fixture-agent:scope=fixture-agent'
    + `:at=${encodeURIComponent('2026-01-01T00:00:00.000Z')}`;
  const orphan = addMemory(workspace, {
    type: 'aprendizaje', text: 'alpha orphan fact without index', author: 'fixture-agent', source,
  });

  result = runs.searchMemory({ query: 'alpha orphan', projectSessionId });
  assert.ok(!result.items.some((i) => i.factId === orphan.id),
    'unindexed fact is not silently promoted into search');
  assert.ok(result.dangling.some((d) => d.factId === orphan.id && d.kind === 'fact-without-index'
    && d.runId === runId && d.projectSessionId === projectSessionId && d.eventId === eventId),
    `orphan reported dangling, got ${JSON.stringify(result.dangling)}`);
  assert.equal(runs.getMemory({ factId: orphan.id }).state, 'unavailable',
    'unindexed id does not resolve through the run index');
});

test('T6 broken ledger: run-memory writes fail closed and never report success', (t) => {
  const { make, workspace } = fixture(t);
  const runs = make();
  const { runId } = runs.open({ projectSessionId });
  runs.send({ runId, text: 'alpha seed event before breakage' });
  addMemory(workspace, { type: 'aprendizaje', text: 'seed row so the ledger exists' });

  const ledger = parkLedger(workspace);
  try {
    const rejectsWrite = (err) => Boolean(err && /EISDIR|EACCES|EPERM/.test(err.code ?? err.message));
    assert.throws(() => runs.writeMemory({ runId, text: 'alpha never saved' }), rejectsWrite);
    assert.throws(() => runs.summarizeRun(runId), rejectsWrite);
    // No success was reported and no index row was minted for the failed
    // writes: search finds nothing and reports no dangling index rows.
    const result = runs.searchMemory({ query: 'alpha never', projectSessionId });
    assert.deepEqual(result.items, []);
    assert.deepEqual(result.dangling, []);
  } finally {
    ledger.restore();
  }
  // After restore the same writes work again (failure was the ledger, only).
  const saved = runs.writeMemory({ runId, text: 'alpha saved after restore' });
  assert.ok(runs.searchMemory({ query: 'alpha saved', runId }).items
    .some((i) => i.factId === saved.factId));
});

test('T6 supervisor: memory failure never blocks a pass; complete stores the final summary', async (t) => {
  const delivery = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-runmem-delivery-'));
  t.after(() => fs.rmSync(delivery, { recursive: true, force: true }));
  const runId = '00000000-0000-4000-8000-000000000010';
  const receiptId = '00000000-0000-4000-8000-000000000011';
  const followupId = expectedFollowupId(projectSessionId, `mission:${runId}:cp:0`);
  const call = async (name) => {
    if (name === 'silka_run_inbox') {
      return { items: [{ eventId: receiptId, source: 'runtime' }], hasMore: false, nextCursor: '' };
    }
    if (name === 'silka_run_followups') {
      return { targets: [{ id: followupId, runId, sessionId }] };
    }
    if (name === 'silka_run_evidence') {
      return { state: 'found', eventId: receiptId,
        execution: { status: 'completed', exitCode: 0, binding: { sessionId } } };
    }
    throw new Error('unexpected call ' + name);
  };
  const publishPass = async () => {
    fs.writeFileSync(path.join(delivery, followupId + '.json'),
      JSON.stringify({ phase: 'sent', eventId: receiptId }));
    return [{ id: followupId, state: 'sent' }];
  };
  const base = {
    projectSessionId, runId, checkpoints: [{ task: 'alpha task', acceptance: 'alpha accepted' }],
    directory: delivery, call, publishPass, verify: async () => true,
    delegate: async () => { throw new Error('must not delegate: followup row exists'); },
  };

  // Memory down: passes still complete, degraded memory field attached.
  const broken = createMissionSupervisor({
    ...base,
    memory: {
      summarizeRun: async () => { throw Object.assign(new Error('EISDIR'), { code: 'EISDIR' }); },
      memoryState: async () => { throw Object.assign(new Error('EISDIR'), { code: 'EISDIR' }); },
    },
  });
  assert.equal((await broken.pass()).state, 'published');
  const doneBroken = await broken.pass();
  assert.equal(doneBroken.state, 'complete');
  assert.deepEqual(doneBroken.memory, { state: 'unavailable' });

  // Memory up: complete pass stores the summary and exposes derived state.
  let summarizedWith;
  const healthy = createMissionSupervisor({
    ...base,
    memory: {
      summarizeRun: async (args) => { summarizedWith = args; return { factId: 'sumfact1', eventId: receiptId }; },
      memoryState: async () => ({ factsCount: 3, lastSummaryEventId: receiptId, summaryFactId: 'sumfact1' }),
    },
  });
  const done = await healthy.pass();
  assert.equal(done.state, 'complete');
  assert.deepEqual(summarizedWith, { runId, projectSessionId });
  assert.equal(done.memory.factsCount, 3);
  assert.equal(done.memory.lastSummaryEventId, receiptId);
  assert.equal(done.memory.summaryFactId, 'sumfact1');

  // No memory dep at all: the pass shape is exactly as before.
  const plain = createMissionSupervisor(base);
  const plainDone = await plain.pass();
  assert.equal(plainDone.state, 'complete');
  assert.ok(!Object.hasOwn(plainDone, 'memory'));
});

test('T7 MCP: bridge exposes memory write/search/summarize/state with closed schemas', async (t) => {
  // TRIAGE-A2-FLAGS per-test opt-in: memory tools are default-off in the
  // connector; the off state is proven in test/feature-flags.test.mjs.
  const previousMemoryFlag = process.env.SILKA_RUN_MEMORY;
  process.env.SILKA_RUN_MEMORY = '1';
  t.after(() => {
    if (previousMemoryFlag === undefined) delete process.env.SILKA_RUN_MEMORY;
    else process.env.SILKA_RUN_MEMORY = previousMemoryFlag;
  });
  const mcpProject = '00000000-0000-4000-8000-0000000000bb';
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-runmem-mcp-ws-'));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const fakeProjects = {
    requireProject(id) {
      if (id !== mcpProject) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
      return { id, root: workspace };
    },
    delegation: () => ({ async observeRuntime() { throw new Error('unused'); } }),
  };
  const schema = (name, description, properties, required = Object.keys(properties)) => ({
    name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
  });
  const runTools = createRunTools({
    settings: {}, projects: fakeProjects, ensureReady: async () => {}, connectorId: 'fixture',
    schema,
    projectSessionIdProp: { type: 'string', pattern: '^[0-9a-f-]{36}$' },
    sessionIdProp: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,128}$' },
  });
  const unused = async () => { throw Object.assign(new Error('unused'), { code: 'E_POLICY' }); };
  const server = new Server({ name: 'silka-test', version: '0.0.0' }, { capabilities: { tools: {} } });
  registerDelegationTools(server, { delegate: unused, status: unused, send: unused }, null, runTools);
  const client = new Client({ name: 'dot-test', version: '0.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  t.after(async () => { await client.close(); await server.close(); });

  const listed = (await client.listTools()).tools;
  for (const name of ['silka_run_memory_write', 'silka_run_memory_search',
    'silka_run_summarize_run', 'silka_run_memory_state']) {
    const tool = listed.find((entry) => entry.name === name);
    assert.ok(tool, `${name} is listed`);
    assert.equal(tool.inputSchema.additionalProperties, false, `${name} input closed`);
  }
  const call = async (name, args, operation) => {
    const response = await client.callTool({
      name, arguments: args,
      ...(operation ? { _meta: { 'silka/operation-id': operation } } : {}),
    });
    assert.equal(Boolean(response.isError), false, JSON.stringify(response));
    return response.structuredContent;
  };

  const { runId } = await call('silka_run_open', { projectSessionId: mcpProject }, 'open-mcp-1');
  const written = await call('silka_run_memory_write',
    { runId, text: 'alpha mcp bridge fact' }, 'write-mcp-1');
  assert.equal(written.kind, 'fact');
  const replay = await call('silka_run_memory_write',
    { runId, text: 'alpha mcp bridge fact' }, 'write-mcp-1');
  assert.equal(replay.factId, written.factId, 'operation-id replay is idempotent over MCP');

  const hits = await call('silka_run_memory_search', { query: 'alpha mcp', projectSessionId: mcpProject });
  assert.equal(hits.items[0].factId, written.factId);
  assert.equal(hits.items[0].provenance.runId, runId);
  assert.equal(hits.items[0].provenance.actor, 'fixture');

  const foreign = await call('silka_run_memory_search', { query: 'alpha', projectSessionId: wrongProject });
  assert.deepEqual(foreign, { state: 'unavailable', items: [], dangling: [] });

  const summary = await call('silka_run_summarize_run', { runId });
  assert.equal(summary.kind, 'summary');
  const state = await call('silka_run_memory_state', { runId });
  assert.equal(state.factsCount, 2, 'one fact + one summary indexed for the run');
  assert.equal(state.summaryFactId, summary.factId);
});

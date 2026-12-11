// Production-path measurement for the five §7 features that had no evidence
// (self-edit 7.5, swarms 7.6, memory 7.7, budgets/cache 7.11, A2A 7.14).
// Drives createRunTools (the exact object the MCP bridge exposes) with the
// feature flags on, in a temp config dir and with no network or hub.
// Prints one JSON document; numbers are measured on this machine only.
//   node evals/beta/p2-evidence.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-p2-'));
process.env.SILKA_CONFIG_DIR = path.join(root, 'config');
process.env.SILKA_DATA_DIR = path.join(root, 'data');
for (const f of ['SELFEDIT', 'VARIANTS', 'MEMORY', 'BUDGETS', 'A2A']) process.env[`SILKA_RUN_${f}`] = '1';
const { createRunTools } = await import('../../src/silka/run-connector.mjs');

const workspace = path.join(root, 'ws');
fs.mkdirSync(workspace, { recursive: true });
const projectSessionId = randomUUID();
const projects = {
  requireProject(id) {
    if (id !== projectSessionId) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
    return { id, root: workspace };
  },
  delegation: () => ({
    async observeRuntime({ sessionId } = {}) { return { sessionId, turn: 1, status: 'completed', evidence: { observed: { exitCode: 0 } } }; },
    async confirmedSession() { return null; },
    async send() { throw Object.assign(new Error('unused'), { code: 'E_POLICY' }); },
  }),
};
const schema = (name, description, properties, required = Object.keys(properties)) => ({
  name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
});
const tools = createRunTools({
  settings: { runCompletion: { projectSessionId, repo: 'fixture/repo', pr: 1 } }, projects, ensureReady: async () => {}, connectorId: 'p2', schema,
  projectSessionIdProp: { type: 'string', pattern: '^[0-9a-f-]{36}$' },
  sessionIdProp: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,128}$' },
});
const call = (name, args) => tools.actions.get(name)(args);
const ms = async (fn) => { const t0 = performance.now(); const value = await fn(); return { value, ms: +(performance.now() - t0).toFixed(2) }; };
const attempt = async (fn) => { try { return { ok: true, value: await fn() }; } catch (e) { return { ok: false, code: e.code ?? null, message: String(e.message).slice(0, 160) }; } };

const out = { node: process.version, platform: process.platform, flagsOn: Object.keys(tools.features).filter((k) => tools.features[k]) };
const opened = await call('silka_run_open', { projectSessionId });
const runId = opened.runId;
await call('silka_run_send', { runId, text: 'p2 evidence note' });

// Receipt through the production observe path (also evidences §6.4 hub identity).
const sessionId = randomUUID();
const obs = await call('silka_run_observe', { runId, projectSessionId, sessionId, turn: 1 });
const receiptEventId = obs.eventId;
out.receiptHub = (await call('silka_run_evidence', { eventId: receiptEventId })).execution?.hub ?? null;

// 7.7 shared memory: write N facts, search, summarize; measure cost and handoff size.
{
  const N = 50;
  const w = await ms(async () => { for (let i = 0; i < N; i++) await call('silka_run_memory_write', { runId, text: `fact ${i}: the build uses node ${20 + (i % 5)} and pnpm` }); });
  const s = await ms(() => call('silka_run_memory_search', { query: 'node', runId, limit: 10 }));
  const sum = await ms(() => call('silka_run_summarize_run', { runId }));
  out.memory = { facts: N, writeTotalMs: w.ms, writePerFactMs: +(w.ms / N).toFixed(2), searchMs: s.ms, searchHits: s.value.items.length, searchDangling: s.value.dangling?.length ?? null,
    summarizeMs: sum.ms, summaryBytes: Buffer.byteLength(JSON.stringify(sum.value)), summaryCapBytes: 1024 };
}
// 7.11 budgets + cache: set a 2-turn budget, read state, exact-hash cache roundtrip.
{
  const set = await ms(() => call('silka_run_set_budget', { runId, budget: { maxTurns: 2 } }));
  const st = await ms(() => call('silka_run_budget_state', { runId }));
  const eventId = receiptEventId;
  const args = { projectSessionId, task: 'summarize README', access: 'read-only', role: 'plan' };
  const miss = await call('silka_run_semantic_cache_lookup', args);
  const store = await attempt(() => call('silka_run_semantic_cache_store', { ...args, eventId }));
  const hit = await ms(() => call('silka_run_semantic_cache_lookup', args));
  const near = await call('silka_run_semantic_cache_lookup', { ...args, task: 'summarize the README' });
  out.budgetsCache = { setBudgetMs: set.ms, stateMs: st.ms, dimensions: st.value.dimensions, tokensState: st.value.spend.tokensState,
    cacheFirstLookupHit: miss.hit, store: store.ok ? { cached: store.value.cached, reason: store.value.reason ?? null } : store, cacheSecondLookupHit: hit.value.hit, cacheLookupMs: hit.ms,
    cacheNearDuplicateHit: near.hit, note: 'exact-hash only; spend saved by the cache is not measured (needs real worker tokens)' };
}
// 7.6 swarms: spawn 3 variants for checkpoint 0 through the tool; idempotent replay.
{
  const a = await attempt(() => call('silka_run_spawn_variants', { runId, projectSessionId, checkpointIndex: 0, count: 3 }));
  const b = await attempt(() => call('silka_run_spawn_variants', { runId, projectSessionId, checkpointIndex: 0, count: 3 }));
  out.swarms = { spawn: a.ok ? { count: a.value.count, alreadySpawned: a.value.alreadySpawned, variants: a.value.variants.length } : a,
    replay: b.ok ? { alreadySpawned: b.value.alreadySpawned } : b,
    note: 'mechanics only: launching variant sessions and best-of-N win-rate/cost need a real hub + worker and were not run' };
}
// 7.5 self-edit: propose -> apply -> rollback through the tools. Evaluation is not wired in production.
{
  const p = await attempt(() => call('silka_run_self_edit_propose', { runId, kind: 'prompt', target: 'prompt.resultFormat', value: 'Return JSON only.', rationale: 'p2 evidence' }));
  const proposalId = p.ok ? p.value.proposalId : null;
  const ap = proposalId ? await attempt(() => call('silka_run_self_edit_apply', { proposalId })) : null;
  const rb = ap?.ok && proposalId ? await attempt(() => call('silka_run_self_edit_rollback', { proposalId })) : null;
  const gate = await attempt(() => call('silka_run_self_edit_propose', { runId, kind: 'harness-config', target: 'evals.gate', value: 'off', rationale: 'must be refused' }));
  out.selfEdit = { propose: p.ok ? p.value.state : p, apply: ap && (ap.ok ? { state: ap.value.state, evaluated: ap.value.evaluation ?? ap.value.evaluated ?? null } : ap),
    rollback: rb && (rb.ok ? rb.value.state : rb), refusesEvalGateEdit: gate.ok ? 'NOT REFUSED' : gate.code,
    note: 'evaluate runner is not injected by the bridge (run-connector.mjs): improvement from a self-edit is not measured' };
}
// 7.14 A2A: send + inbox through the tools; negotiation execution is library-only.
{
  const envelope = { protocol: 'silka-a2a', version: 1, id: randomUUID(), kind: 'discover', from: { nodeId: null, participantId: 'alice', actor: 'p2' },
    to: { participantId: 'bob' }, runId, projectSessionId, payload: {}, sentAt: new Date().toISOString() };
  const s1 = await ms(() => call('silka_a2a_send', { envelope }));
  const s2 = await attempt(() => call('silka_a2a_send', { envelope }));
  const inbox = await ms(() => call('silka_a2a_inbox', { runId, participantId: 'bob' }));
  out.a2a = { sendMs: s1.ms, replaySameId: s2.ok ? { messageId: s2.value.messageId === s1.value.messageId ? 'same' : 'DIFFERENT' } : s2,
    inboxMs: inbox.ms, inboxCount: inbox.value.messages.length, note: 'negotiation accept->delegate is library-only; no two-agent run was executed' };
}
console.log(JSON.stringify(out, null, 2));
fs.rmSync(root, { recursive: true, force: true });

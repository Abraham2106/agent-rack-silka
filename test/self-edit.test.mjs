// SELF-IMPROVING slice (§7.5 smallest honest slice): agents propose patches
// to their OWN prompts/tools/harness CONFIG (never Silka source, never the
// evals/gates/self-edit code), candidates are evaluated against the eval
// suite through an injected runner (deterministic-checks-first via the real
// composeCaseVerdict), and only winners are applied — versioned against the
// live value (baseHash), reversible, with score-based auto-rollback.
// Temp stores + fake runners only; the real evals harness is exercised once
// through its fake model (test/evals.test.mjs style).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { createMemoryTelemetrySink } from '../src/silka/telemetry.mjs';
import { createDelegation } from '../src/silka/delegation.mjs';
import {
  taskEnvelope, followUpEnvelope, DEFAULT_RESULT_FORMAT,
} from '../src/silka/task-envelope.mjs';
import { loadRouting, resolveRouting } from '../src/silka/routing.mjs';
import { automaticMemoryEnabled } from '../src/silka/tasks/recipe.mjs';
import { journalBytes } from './journal-files.mjs';

const projectSessionId = '00000000-0000-4000-8000-000000000001';
const NEW_FORMAT = 'JSON result only: {"summary":"","files":[],"tests":[],"blockers":[]} (self-edit candidate).';
const passRunner = async () => ({ score: 1, passed: 2, total: 2 });

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-selfedit-'));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-selfedit-ws-'));
  t.after(() => {
    fs.rmSync(directory, { recursive: true, force: true });
    fs.rmSync(workspace, { recursive: true, force: true });
  });
  const sink = createMemoryTelemetrySink();
  let clockMs = Date.parse('2026-01-01T00:00:00.000Z');
  const now = () => new Date(clockMs += 1000).toISOString();
  const make = (actor) => createPersistentRuns({
    directory, actor, now, telemetry: sink,
    authorize(id) {
      if (id !== projectSessionId) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
    },
    selfEditWorkspaceFor: (id) => (id === projectSessionId ? workspace : undefined),
    memoryWorkspaceFor: (id) => (id === projectSessionId ? workspace : undefined),
  });
  const storeFile = () => journalBytes(directory).toString();
  return { directory, workspace, sink, make, storeFile };
}
const proposePrompt = (runs, runId, extra = {}) => runs.proposeSelfEdit({
  runId, kind: 'prompt', target: 'prompt.resultFormat', value: NEW_FORMAT,
  rationale: 'Tighten the result contract.', ...extra,
});
const spec = { workspace: 'demo', task: 'Do the thing.', acceptance: 'It is done.', role: 'implement', access: 'workspace-write', idempotencyKey: 'selfedit-fixture-1' };

test('T1 happy path: propose prompt patch -> evaluate (pass) -> apply changes the real prompt builder -> rollback restores byte-identical previous value', async (t) => {
  const fx = fixture(t);
  const runs = fx.make('alice'); // legacy mode: no grants, today's rights unchanged
  const { runId } = runs.open({ projectSessionId });
  const beforeEnvelope = taskEnvelope(spec);
  assert.ok(beforeEnvelope.includes(DEFAULT_RESULT_FORMAT));

  const proposal = proposePrompt(runs, runId);
  assert.equal(proposal.state, 'proposed');
  assert.match(proposal.baseHash, /^[0-9a-f]{64}$/);
  assert.equal(runs.effectiveSelfEditValue(projectSessionId, 'prompt.resultFormat'), DEFAULT_RESULT_FORMAT);

  const evaluated = await runs.evaluateSelfEdit({ proposalId: proposal.proposalId, runEvals: passRunner });
  assert.equal(evaluated.state, 'accepted');
  assert.equal(evaluated.evalResult.gate, 'pass');
  assert.equal(evaluated.evalResult.score, 1);
  // Evaluation never mutates the live config.
  assert.equal(runs.effectiveSelfEditValue(projectSessionId, 'prompt.resultFormat'), DEFAULT_RESULT_FORMAT);

  const applied = runs.applySelfEdit({ proposalId: proposal.proposalId });
  assert.equal(applied.applied, true);
  assert.equal(applied.alreadyApplied, false);
  assert.equal(runs.effectiveSelfEditValue(projectSessionId, 'prompt.resultFormat'), NEW_FORMAT);

  // The real consumer: taskEnvelope fed with the effective store value.
  assert.ok(taskEnvelope(spec, { resultFormat: runs.effectiveSelfEditValue(projectSessionId, 'prompt.resultFormat') }).includes(NEW_FORMAT));
  assert.ok(!taskEnvelope(spec, { resultFormat: runs.effectiveSelfEditValue(projectSessionId, 'prompt.resultFormat') }).includes(DEFAULT_RESULT_FORMAT));
  assert.ok(followUpEnvelope('next?', { resultFormat: NEW_FORMAT }).includes(NEW_FORMAT));

  // ...and through delegation dispatch, the production prompt path.
  let dispatchedPrompt = null;
  const delegation = createDelegation({
    file: path.join(fx.directory, 'ledger.json'),
    resolveWorkspace: () => fx.workspace,
    selectAgent: () => ({ agent: 'codex', model: 'gpt-test' }),
    stamp: (prompt) => prompt,
    resultFormatFor: () => runs.effectiveSelfEditValue(projectSessionId, 'prompt.resultFormat'),
    async callHub(name, args) {
      if (name === 'agent_session_create') {
        dispatchedPrompt = args.prompt;
        return { sessionId: 'sess-selfedit-1', agentId: 'codex', status: 'queued' };
      }
      throw Object.assign(new Error(`unexpected ${name}`), { code: 'E_HUB' });
    },
  });
  await delegation.delegate(spec);
  assert.ok(dispatchedPrompt.includes(NEW_FORMAT), 'dispatch prompt must carry the applied format');

  const rolled = runs.rollbackSelfEdit({ proposalId: proposal.proposalId });
  assert.equal(rolled.rolledBack, true);
  assert.equal(rolled.state, 'rolled-back');
  assert.equal(runs.effectiveSelfEditValue(projectSessionId, 'prompt.resultFormat'), DEFAULT_RESULT_FORMAT);
  assert.equal(taskEnvelope(spec), beforeEnvelope, 'rollback restores the byte-identical previous envelope');

  // Telemetry: ids/kind/score only — never patch values or rationale text.
  const names = fx.sink.events.map((e) => e.name);
  for (const expected of ['selfedit.proposed', 'selfedit.evaluated', 'selfedit.accepted', 'selfedit.applied', 'selfedit.rolled_back']) {
    assert.ok(names.includes(expected), `missing telemetry ${expected}: ${names.join(',')}`);
  }
  const serialized = JSON.stringify(fx.sink.events);
  assert.ok(!serialized.includes(NEW_FORMAT));
  assert.ok(!serialized.includes('Tighten the result contract'));
  const evaluatedEvent = fx.sink.events.find((e) => e.name === 'selfedit.evaluated');
  assert.equal(evaluatedEvent.attributes.proposalId, proposal.proposalId);
  assert.equal(evaluatedEvent.attributes.kind, 'prompt');
  assert.equal(evaluatedEvent.attributes.score, 1);
});

test('T2 gate: deterministic exact failure beats a judge pass (composeCaseVerdict) -> rejected, config untouched', async (t) => {
  const fx = fixture(t);
  const runs = fx.make('alice');
  const { runId } = runs.open({ projectSessionId });
  const before = runs.effectiveSelfEditValue(projectSessionId, 'prompt.resultFormat');
  const proposal = proposePrompt(runs, runId);
  // The judge passes every case (score would be 1), but case 'a' fails its
  // deterministic exact check: deterministic-checks-first must reject.
  const runner = async () => ({
    cases: [
      { id: 'a', exactResult: { ok: false }, judgePassed: true },
      { id: 'b', exactResult: { ok: true }, judgePassed: true },
    ],
  });
  const evaluated = await runs.evaluateSelfEdit({ proposalId: proposal.proposalId, runEvals: runner });
  assert.equal(evaluated.state, 'rejected');
  assert.equal(evaluated.evalResult.gate, 'fail');
  assert.equal(evaluated.evalResult.exactFailures, 1);
  assert.equal(evaluated.evalResult.casesPass, 1);
  assert.equal(evaluated.evalResult.casesTotal, 2);
  assert.equal(runs.effectiveSelfEditValue(projectSessionId, 'prompt.resultFormat'), before);
  assert.throws(() => runs.applySelfEdit({ proposalId: proposal.proposalId }), { code: 'E_CONFLICT' });
  assert.ok(fx.sink.events.some((e) => e.name === 'selfedit.rejected'));
});

test('T3 boundaries: evals/gate/self-edit targets -> E_POLICY with zero writes; unknown target/kind mismatch -> E_INPUT', async (t) => {
  const fx = fixture(t);
  const runs = fx.make('alice');
  const { runId } = runs.open({ projectSessionId });
  const beforeBytes = fx.storeFile();
  const forbidden = [
    'evals/lib/runner.mjs',
    'evals/perf/compare.mjs',
    'evals/cases',
    'src/silka/self-edit.mjs',
    'src/silka/persistent-runs.mjs',
    'gate.thresholds',
    'compare.regressionPct',
  ];
  for (const target of forbidden) {
    assert.throws(() => runs.proposeSelfEdit({
      runId, kind: 'prompt', target, value: 'x', rationale: 'try to edit the gate',
    }), { code: 'E_POLICY' }, target);
  }
  assert.equal(fx.storeFile(), beforeBytes, 'policy rejections write nothing');
  assert.equal(runs.listSelfEdits({ runId }).proposals.length, 0);

  assert.throws(() => runs.proposeSelfEdit({
    runId, kind: 'prompt', target: 'prompt.bogus', value: 'x', rationale: 'unknown key',
  }), { code: 'E_INPUT' });
  assert.throws(() => runs.proposeSelfEdit({
    runId, kind: 'harness-config', target: 'prompt.resultFormat', value: 'x', rationale: 'kind mismatch',
  }), { code: 'E_INPUT' });
  assert.throws(() => runs.proposeSelfEdit({
    runId, kind: 'prompt', target: 'automaticMemory', value: true, rationale: 'kind mismatch 2',
  }), { code: 'E_INPUT' });
  assert.throws(() => runs.proposeSelfEdit({
    runId, kind: 'prompt', target: 'prompt.resultFormat', value: 'x'.repeat(4001), rationale: 'oversized patch',
  }), { code: 'E_INPUT' });
  assert.equal(runs.listSelfEdits({ runId }).proposals.length, 0);
});

test('T4 drift: live value changed between propose and apply -> E_CONFLICT, no blind apply', async (t) => {
  const fx = fixture(t);
  const runs = fx.make('alice');
  const { runId } = runs.open({ projectSessionId });
  const recipe = path.join(fx.workspace, 'silka.json');
  assert.equal(automaticMemoryEnabled(fx.workspace), true); // absent file: default true
  const proposal = runs.proposeSelfEdit({
    runId, kind: 'harness-config', target: 'automaticMemory', value: false, rationale: 'Stop automatic memory writes.',
  });
  const evaluated = await runs.evaluateSelfEdit({ proposalId: proposal.proposalId, runEvals: passRunner });
  assert.equal(evaluated.state, 'accepted');

  // Drift: a human edits silka.json directly before apply.
  fs.writeFileSync(recipe, JSON.stringify({ automaticMemory: false }, null, 2) + '\n', 'utf8');
  const driftedBytes = fs.readFileSync(recipe, 'utf8');
  assert.throws(() => runs.applySelfEdit({ proposalId: proposal.proposalId }), { code: 'E_CONFLICT' });
  assert.equal(fs.readFileSync(recipe, 'utf8'), driftedBytes, 'conflicting apply writes nothing');
  const [row] = runs.listSelfEdits({ runId }).proposals;
  assert.equal(row.appliedAt, null);
  assert.equal(row.state, 'accepted');

  // Drift resolved back to the proposal base: apply now succeeds.
  fs.rmSync(recipe, { force: true });
  assert.equal(runs.applySelfEdit({ proposalId: proposal.proposalId }).applied, true);
  assert.equal(automaticMemoryEnabled(fx.workspace), false);
});

test('T5 auto-rollback: re-eval below acceptance score minus epsilon rolls back; within epsilon stays', async (t) => {
  const fx = fixture(t);
  const runs = fx.make('alice');
  const { runId } = runs.open({ projectSessionId });
  const proposal = proposePrompt(runs, runId);
  await runs.evaluateSelfEdit({
    proposalId: proposal.proposalId,
    runEvals: async () => ({ score: 0.95, passed: 19, total: 20 }),
  });
  runs.applySelfEdit({ proposalId: proposal.proposalId });
  assert.equal(runs.effectiveSelfEditValue(projectSessionId, 'prompt.resultFormat'), NEW_FORMAT);

  const within = await runs.reevaluateSelfEdit({
    proposalId: proposal.proposalId, epsilon: 0.05,
    runEvals: async () => ({ score: 0.9, passed: 18, total: 20 }),
  });
  assert.equal(within.rolledBack, false);
  assert.equal(within.state, 'accepted');
  assert.equal(within.reevalResult.score, 0.9);
  assert.equal(runs.effectiveSelfEditValue(projectSessionId, 'prompt.resultFormat'), NEW_FORMAT);

  const dropped = await runs.reevaluateSelfEdit({
    proposalId: proposal.proposalId, epsilon: 0.05,
    runEvals: async () => ({ score: 0.89, passed: 89, total: 100 }),
  });
  assert.equal(dropped.rolledBack, true);
  assert.equal(dropped.state, 'rolled-back');
  assert.equal(dropped.acceptanceScore, 0.95);
  assert.equal(runs.effectiveSelfEditValue(projectSessionId, 'prompt.resultFormat'), DEFAULT_RESULT_FORMAT);
  const [row] = runs.listSelfEdits({ runId }).proposals;
  assert.equal(row.state, 'rolled-back');
  assert.equal(row.rollbackReason, 'auto-eval-drop');
});

test('T6 concurrency/idempotency: parallel evaluate runs the runner once; parallel apply applies once; replays return existing', async (t) => {
  const fx = fixture(t);
  const runs = fx.make('alice');
  const { runId } = runs.open({ projectSessionId });
  const proposal = proposePrompt(runs, runId);
  let calls = 0;
  const counting = async () => { calls += 1; return { score: 1, passed: 2, total: 2 }; };
  const [e1, e2] = await Promise.all([
    runs.evaluateSelfEdit({ proposalId: proposal.proposalId, runEvals: counting }),
    runs.evaluateSelfEdit({ proposalId: proposal.proposalId, runEvals: counting }),
  ]);
  assert.equal(calls, 1, 'runner must run exactly once');
  assert.equal(e1.state, 'accepted');
  assert.equal(e2.state, 'accepted');

  // Cross-instance replay returns the stored result without re-running.
  const other = fx.make('alice');
  let otherCalls = 0;
  const replayed = await other.evaluateSelfEdit({
    proposalId: proposal.proposalId,
    runEvals: async () => { otherCalls += 1; return { score: 0, passed: 0, total: 1 }; },
  });
  assert.equal(replayed.state, 'accepted');
  assert.equal(replayed.alreadyEvaluated, true);
  assert.equal(otherCalls, 0);

  const [a1, a2] = await Promise.all([
    Promise.resolve().then(() => runs.applySelfEdit({ proposalId: proposal.proposalId })),
    Promise.resolve().then(() => other.applySelfEdit({ proposalId: proposal.proposalId })),
  ]);
  assert.equal([a1, a2].filter((a) => a.applied && !a.alreadyApplied).length, 1);
  assert.equal([a1, a2].filter((a) => a.alreadyApplied).length, 1);
  assert.equal(fx.sink.events.filter((e) => e.name === 'selfedit.applied').length, 1);
  const again = runs.applySelfEdit({ proposalId: proposal.proposalId });
  assert.equal(again.alreadyApplied, true);
  assert.equal(runs.effectiveSelfEditValue(projectSessionId, 'prompt.resultFormat'), NEW_FORMAT);

  // Cross-instance: a second store evaluating while the first is mid-run
  // waits for the claim instead of running its own runner.
  const second = proposePrompt(runs, runId, { value: NEW_FORMAT + ' race' });
  let slowCalls = 0;
  let rivalCalls = 0;
  const slow = async () => {
    slowCalls += 1;
    await new Promise((resolve) => { setTimeout(resolve, 60); });
    return { score: 1, passed: 1, total: 1 };
  };
  const rival = async () => { rivalCalls += 1; return { score: 0, passed: 0, total: 1 }; };
  const [r1, r2] = await Promise.all([
    runs.evaluateSelfEdit({ proposalId: second.proposalId, runEvals: slow }),
    other.evaluateSelfEdit({ proposalId: second.proposalId, runEvals: rival }),
  ]);
  assert.equal(slowCalls, 1);
  assert.equal(rivalCalls, 0, 'the losing instance must not re-run evals');
  assert.equal(r1.state, 'accepted');
  assert.equal(r2.state, 'accepted');
  assert.equal(r2.alreadyEvaluated, true);
});

test('T7 roles: viewer cannot propose, editor proposes but cannot evaluate/apply, coordinator evaluates/applies; system evaluate needs an unbound instance', async (t) => {
  const fx = fixture(t);
  const alice = fx.make('alice');
  const { runId } = alice.open({ projectSessionId });
  alice.grantRun({ runId, participantId: 'bob', role: 'viewer' }); // seeds alice as owner
  alice.grantRun({ runId, participantId: 'carol', role: 'editor' });
  alice.grantRun({ runId, participantId: 'dave', role: 'coordinator' });
  const bob = fx.make('bob');
  const carol = fx.make('carol');
  const dave = fx.make('dave');

  assert.throws(() => proposePrompt(bob, runId), { code: 'E_FORBIDDEN' });
  const proposal = proposePrompt(carol, runId);
  assert.equal(proposal.state, 'proposed');

  await assert.rejects(
    () => carol.evaluateSelfEdit({ proposalId: proposal.proposalId, runEvals: passRunner }),
    { code: 'E_FORBIDDEN' });
  // A bound instance cannot self-assert "system".
  await assert.rejects(
    () => carol.evaluateSelfEdit({ proposalId: proposal.proposalId, system: true, runEvals: passRunner }),
    { code: 'E_FORBIDDEN' });
  const evaluated = await dave.evaluateSelfEdit({ proposalId: proposal.proposalId, runEvals: passRunner });
  assert.equal(evaluated.state, 'accepted');

  assert.throws(() => carol.applySelfEdit({ proposalId: proposal.proposalId }), { code: 'E_FORBIDDEN' });
  assert.equal(dave.applySelfEdit({ proposalId: proposal.proposalId }).applied, true);
  assert.throws(() => bob.rollbackSelfEdit({ proposalId: proposal.proposalId }), { code: 'E_FORBIDDEN' });
  assert.equal(dave.rollbackSelfEdit({ proposalId: proposal.proposalId }).rolledBack, true);

  // System path: an instance with no configured actor (in-process supervisor)
  // may evaluate with system:true and no participant claim.
  const proposal2 = proposePrompt(carol, runId, { value: NEW_FORMAT + ' v2' });
  const supervisor = fx.make(undefined);
  const sysEval = await supervisor.evaluateSelfEdit({
    proposalId: proposal2.proposalId, system: true, runEvals: passRunner,
  });
  assert.equal(sysEval.state, 'accepted');
});

test('T8 file-backed targets: routing models and automaticMemory apply through their real files and roll back', async (t) => {
  const fx = fixture(t);
  const runs = fx.make('alice');
  const { runId } = runs.open({ projectSessionId });

  // tool-config: routing.implementar.media.models in .silka/routing.json,
  // consumed by loadRouting/resolveRouting (delegation-bridge selectAgent).
  const routingProposal = runs.proposeSelfEdit({
    runId, kind: 'tool-config', target: 'routing.implementar.media.models',
    value: ['gpt-selfedit-x', 'gpt-selfedit-y'], rationale: 'Prefer the newer model.',
  });
  await runs.evaluateSelfEdit({ proposalId: routingProposal.proposalId, runEvals: passRunner });
  runs.applySelfEdit({ proposalId: routingProposal.proposalId });
  const routing = loadRouting(fx.workspace);
  assert.deepEqual(routing.rules.implementar.media.models, ['gpt-selfedit-x', 'gpt-selfedit-y']);
  assert.equal(resolveRouting({ role: 'implementar', size: 'media' }, { routing }).model, 'gpt-selfedit-x');
  runs.rollbackSelfEdit({ proposalId: routingProposal.proposalId });
  assert.equal(loadRouting(fx.workspace).rules.implementar?.media?.models, undefined);
  assert.equal(fs.existsSync(path.join(fx.workspace, '.silka', 'routing.json')), false);

  // harness-config: automaticMemory in silka.json, consumed by
  // automaticMemoryEnabled (state.mjs / tasks manager prompt injection).
  const memoryProposal = runs.proposeSelfEdit({
    runId, kind: 'harness-config', target: 'automaticMemory', value: false, rationale: 'Pause automatic memory.',
  });
  await runs.evaluateSelfEdit({ proposalId: memoryProposal.proposalId, runEvals: passRunner });
  runs.applySelfEdit({ proposalId: memoryProposal.proposalId });
  assert.equal(automaticMemoryEnabled(fx.workspace), false);
  runs.rollbackSelfEdit({ proposalId: memoryProposal.proposalId });
  assert.equal(automaticMemoryEnabled(fx.workspace), true);
  assert.equal(fs.existsSync(path.join(fx.workspace, 'silka.json')), false);
});

test('T9 version chain: superseding proposal applies over the previous winner; rolling it back restores the previous winner', async (t) => {
  const fx = fixture(t);
  const runs = fx.make('alice');
  const { runId } = runs.open({ projectSessionId });
  const first = proposePrompt(runs, runId);
  await runs.evaluateSelfEdit({ proposalId: first.proposalId, runEvals: passRunner });
  runs.applySelfEdit({ proposalId: first.proposalId });

  const second = proposePrompt(runs, runId, {
    value: NEW_FORMAT + ' v2', supersedes: first.proposalId, rationale: 'Refine further.',
  });
  assert.equal(second.supersedes, first.proposalId);
  await runs.evaluateSelfEdit({ proposalId: second.proposalId, runEvals: passRunner });
  const applied = runs.applySelfEdit({ proposalId: second.proposalId });
  assert.equal(applied.applied, true);
  assert.equal(runs.effectiveSelfEditValue(projectSessionId, 'prompt.resultFormat'), NEW_FORMAT + ' v2');

  const rolled = runs.rollbackSelfEdit({ proposalId: second.proposalId });
  assert.equal(rolled.rolledBack, true);
  assert.equal(runs.effectiveSelfEditValue(projectSessionId, 'prompt.resultFormat'), NEW_FORMAT);
  const rows = Object.fromEntries(runs.listSelfEdits({ runId }).proposals.map((r) => [r.id, r]));
  assert.equal(rows[second.proposalId].rollbackOf, first.proposalId);
  assert.equal(rows[first.proposalId].state, 'accepted');

  // Idempotent operation replay on propose returns the same proposal.
  const onceArgs = { runId, kind: 'prompt', target: 'prompt.resultFormat', value: NEW_FORMAT + ' v3', rationale: 'Once only.' };
  const p1 = runs.proposeSelfEdit(onceArgs, 'selfedit-once-1');
  const p2 = runs.proposeSelfEdit(onceArgs, 'selfedit-once-1');
  assert.equal(p2.proposalId, p1.proposalId);
});

test('T10 default runner: without injection, evaluation uses the existing evals harness (fake model) without side effects', async (t) => {
  const fx = fixture(t);
  const runs = fx.make('alice');
  const { runId } = runs.open({ projectSessionId });
  const proposal = proposePrompt(runs, runId);
  const evaluated = await runs.evaluateSelfEdit(proposal.proposalId);
  assert.equal(evaluated.state, 'accepted');
  assert.equal(evaluated.evalResult.suite, 'evals-harness');
  assert.ok(evaluated.evalResult.casesTotal > 0);
});

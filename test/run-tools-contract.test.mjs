// Persistent-runs tool contract guard (run-tools-v2.mjs): pin the tool set,
// require closed object schemas, compile every pattern, and validate minimal
// synthetic fixture outputs with a dependency-free subset validator.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { runToolsContract } from '../src/silka/run-tools-v2.mjs';

const contract = runToolsContract();

test('v2 wire schemas and descriptions match the original JSON contract', () => {
  assert.equal(createHash('sha256').update(JSON.stringify(contract)).digest('hex'),
    '2e4a43c4a747c5dcc7b383115988263b7f59b691b24a2675fd144063c4fbf4c3');
});

const EXPECTED_TOOL_NAMES = ['silka_run_accept_decision', 'silka_run_budget_state', 'silka_run_decide_approval', 'silka_run_diff', 'silka_run_evidence',
  'silka_run_fork', 'silka_run_grant',
  'silka_run_heartbeat_presence', 'silka_run_inbox', 'silka_run_list_approvals', 'silka_run_list_grants', 'silka_run_list_presence',
  'silka_run_list_scheduler_runs', 'silka_run_mark_budget_paused', 'silka_run_mark_variant_exhausted', 'silka_run_memory_search',
  'silka_run_memory_state', 'silka_run_memory_write', 'silka_run_replay', 'silka_run_request_approval', 'silka_run_revoke_grant',
  'silka_run_select_variant', 'silka_run_self_edit_apply', 'silka_run_self_edit_propose',
  'silka_run_self_edit_rollback', 'silka_run_self_edits', 'silka_run_semantic_cache_lookup', 'silka_run_semantic_cache_store',
  'silka_run_send', 'silka_run_set_budget', 'silka_run_set_scheduler_config', 'silka_run_snapshot', 'silka_run_spawn_variants',
  'silka_run_summarize_run',
  'silka_run_takeover', 'silka_run_update_scheduler_state', 'silka_run_variants']; // sorted

function* walk(node) {
  if (Array.isArray(node)) {
    for (const item of node) yield* walk(item);
    return;
  }
  if (!node || typeof node !== 'object') return;
  yield node;
  for (const value of Object.values(node)) yield* walk(value);
}

// Subset validator: type/enum/const, string pattern + minLength, required
// keys, closed objects, array items. Conditional (allOf/if/then) clauses are
// intentionally out of scope.
function validateSubset(value, schema, at = '$', errors = []) {
  if (Array.isArray(schema.enum)) {
    if (!schema.enum.includes(value)) errors.push(`${at}: ${JSON.stringify(value)} not in enum`);
    return errors;
  }
  if ('const' in schema) {
    if (value !== schema.const) errors.push(`${at}: expected const ${JSON.stringify(schema.const)}`);
    return errors;
  }
  const types = Array.isArray(schema.type) ? schema.type : (schema.type ? [schema.type] : []);
  if (types.length) {
    const ok = types.some((t) => (t === 'string' ? typeof value === 'string'
      : t === 'integer' ? Number.isInteger(value)
        : t === 'number' ? typeof value === 'number'
          : t === 'boolean' ? typeof value === 'boolean'
            : t === 'array' ? Array.isArray(value)
              : t === 'object' ? Boolean(value) && typeof value === 'object' && !Array.isArray(value)
                : t === 'null' ? value === null
                  : false));
    if (!ok) {
      errors.push(`${at}: expected ${types.join('|')}, got ${Array.isArray(value) ? 'array' : typeof value}`);
      return errors;
    }
  }
  if (typeof value === 'string') {
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${at}: pattern mismatch`);
    if (schema.minLength != null && value.length < schema.minLength) errors.push(`${at}: shorter than minLength`);
  }
  if (Array.isArray(value) && schema.items) {
    value.forEach((item, i) => validateSubset(item, schema.items, `${at}[${i}]`, errors));
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of schema.required || []) {
      if (!(key in value)) errors.push(`${at}: missing required '${key}'`);
    }
    if (schema.additionalProperties === false && schema.properties) {
      for (const key of Object.keys(value)) {
        if (!(key in schema.properties)) errors.push(`${at}: unexpected property '${key}'`);
      }
    }
    for (const [key, sub] of Object.entries(schema.properties || {})) {
      if (key in value) validateSubset(value[key], sub, `${at}.${key}`, errors);
    }
  }
  return errors;
}

test('run-tools contract is version 2 with exactly the pinned tool set', () => {
  assert.equal(contract.contractVersion, 2);
  assert.ok(Array.isArray(contract.tools));
  assert.deepEqual(contract.tools.map((t) => t.name).sort(), EXPECTED_TOOL_NAMES);
});

test('every tool input/output schema is a closed object with required within properties', () => {
  for (const tool of contract.tools) {
    for (const side of ['inputSchema', 'outputSchema']) {
      const schema = tool[side];
      assert.equal(schema.type, 'object', `${tool.name}.${side} type`);
      assert.equal(schema.additionalProperties, false, `${tool.name}.${side} additionalProperties`);
      for (const key of schema.required || []) {
        assert.ok(key in (schema.properties || {}), `${tool.name}.${side} required '${key}' not in properties`);
      }
    }
  }
  // Nested object schemas that declare properties must be closed too, and any
  // declared required list must stay within its properties.
  for (const node of walk(contract)) {
    if (node.type === 'object' && node.properties) {
      assert.equal(node.additionalProperties, false, `nested object schema not closed: ${JSON.stringify(node.properties).slice(0, 80)}`);
    }
    if (Array.isArray(node.required) && node.properties) {
      for (const key of node.required) assert.ok(key in node.properties, `nested required '${key}' not in properties`);
    }
  }
});

test('every pattern in every schema compiles as a RegExp', () => {
  const patterns = [...walk(contract)].filter((n) => typeof n.pattern === 'string').map((n) => n.pattern);
  assert.ok(patterns.length >= 5, `parser sanity: expected 5+ patterns, got ${patterns.length}`);
  for (const pattern of patterns) assert.doesNotThrow(() => new RegExp(pattern), pattern);
});

test('minimal synthetic fixtures satisfy each tool outputSchema subset', () => {
  const eventId = '01234567-89ab-cdef-0123-456789abcdef';
  const fixtures = {
    silka_run_send: { eventId },
    silka_run_accept_decision: { eventId, accepted: true, alreadyAccepted: false, queued: false },
    silka_run_evidence: { state: 'pending', eventId },
    silka_run_inbox: {
      items: [{ eventId, source: 'participant', text: 'synthetic event text' }],
      nextCursor: null,
      hasMore: false,
    },
    silka_run_spawn_variants: {
      runId: eventId, checkpointIndex: 0, count: 2, baseKey: 'mission:x:cp:0', alreadySpawned: false,
      variants: [{ index: 0, idempotencyKey: 'mission:x:cp:0:v0', followupId: 'a'.repeat(64),
        created: true, budget: { maxTurns: 3 }, exhausted: false, sessionId: null }],
    },
    silka_run_variants: {
      runId: eventId, checkpointIndex: 0,
      variants: [{ index: 1, followupId: 'b'.repeat(64), idempotencyKey: 'mission:x:cp:0:v1',
        checkpointIndex: 0, count: 2, budget: {}, spawnedAt: '2026-01-01T00:00:00.000Z',
        exhausted: false, sessionId: 'session-1' }],
      selection: { winnerIndex: 1, followupId: 'b'.repeat(64), checkpointIndex: 0,
        selectedAt: '2026-01-01T00:00:00.000Z' },
    },
    silka_run_select_variant: {
      winnerIndex: 1, followupId: 'b'.repeat(64), checkpointIndex: 0,
      selectedAt: '2026-01-01T00:00:00.000Z', alreadySelected: false,
    },
    silka_run_mark_variant_exhausted: {
      exhausted: true, alreadyExhausted: false, index: 0, checkpointIndex: 0,
      exhaustReason: 'turns', turnCount: 4,
    },
    silka_run_memory_write: {
      factId: 'abc12345', runId: eventId, projectSessionId: eventId, eventId,
      kind: 'fact', createdAt: '2026-01-01T00:00:00.000Z', replayed: false,
    },
    silka_run_memory_search: {
      state: 'found',
      items: [{
        factId: 'abc12345', text: 'synthetic fact text', type: 'aprendizaje', kind: 'fact',
        score: 1, createdAt: '2026-01-01T00:00:00.000Z', superseded: false, supersededBy: null,
        provenance: { runId: eventId, eventId, projectSessionId: eventId,
          actor: 'fixture', scope: 'fixture', at: '2026-01-01T00:00:00.000Z' },
      }],
      dangling: [{ factId: 'def67890', kind: 'fact-without-index', runId: eventId,
        projectSessionId: eventId, eventId: null }],
    },
    silka_run_summarize_run: {
      factId: 'abc12345', runId: eventId, projectSessionId: eventId, kind: 'summary',
      eventId, sourceEventIds: [eventId], stateHash: 'a'.repeat(64), created: true,
      supersededFactId: null, textBytes: 321,
    },
    silka_run_memory_state: {
      state: 'found', runId: eventId, projectSessionId: eventId, factsCount: 2,
      lastSummaryEventId: eventId, summaryFactId: 'abc12345', danglingCount: 0,
    },
    silka_run_list_scheduler_runs: {
      projectSessionId: eventId,
      runs: [{
        runId: eventId, projectSessionId: eventId, priority: 3,
        wake: { onMessageToDot: true, cron: '5 12 * * *', onFileChange: ['watched.txt'] },
        hasConfig: true,
        state: { lastAdvancedAt: '2026-01-01T12:00:00.000Z', readySince: null,
          fileSnapshots: { 'watched.txt': 1234.5, 'gone.txt': null },
          lastCronFireMinute: 1767266400000, lastMessageEventId: null },
      }],
    },
    silka_run_update_scheduler_state: {
      runId: eventId,
      state: { lastAdvancedAt: null, readySince: '2026-01-01T12:00:00.000Z', fileSnapshots: {},
        lastCronFireMinute: null, lastMessageEventId: eventId },
    },
    silka_run_set_scheduler_config: {
      runId: eventId, priority: -2, wake: { onMessageToDot: false },
    },
    silka_run_heartbeat_presence: {
      participantId: 'alice', effectiveParticipantId: 'alice', actor: 'connector-1',
      selfAsserted: true, projectSessionId: eventId, runId: eventId, role: 'editor',
      lastSeenAt: '2026-01-01T00:00:00.000Z', firstSeen: true,
      meta: { clientName: 'fixture', cursor: 'inbox-12' },
    },
    silka_run_list_presence: {
      state: 'found', projectSessionId: eventId, runId: null,
      participants: [{
        participantId: 'alice', effectiveParticipantId: 'alice', actor: null,
        selfAsserted: true, projectSessionId: eventId, runId: null, role: null,
        lastSeenAt: '2026-01-01T00:00:00.000Z', meta: { cursor: 'cp0' },
      }],
    },
    silka_run_grant: {
      runId: eventId, projectSessionId: eventId, participantId: 'bob', role: 'viewer',
      grantedBy: 'alice', created: true, seededOwner: true,
    },
    silka_run_revoke_grant: {
      runId: eventId, projectSessionId: eventId, participantId: 'bob', role: 'viewer', revoked: true,
    },
    silka_run_list_grants: {
      runId: eventId, projectSessionId: eventId,
      grants: [{ participantId: 'bob', role: 'viewer', grantedBy: 'alice',
        grantedAt: '2026-01-01T00:00:00.000Z' }],
      holder: { holderId: 'alice', holderSince: '2026-01-01T00:00:00.000Z', live: true },
    },
    silka_run_takeover: {
      runId: eventId, projectSessionId: eventId, holderId: 'bob', previousHolderId: 'alice',
      holderSince: '2026-01-01T00:00:00.000Z', eventId, alreadyHolder: false,
    },
    silka_run_snapshot: {
      runId: eventId, projectSessionId: eventId, atEventId: eventId, includedEventIds: [eventId],
      stateHash: 'a'.repeat(64), capturedAt: '2026-01-01T00:00:00.000Z',
      events: [{
        runId: eventId, at: '2026-01-01T00:00:00.000Z', actor: 'fixture',
        view: { eventId, source: 'participant', text: 'synthetic event text' },
      }],
      forkedFrom: { runId: eventId, eventId, stateHash: 'b'.repeat(64),
        at: '2026-01-01T00:00:00.000Z', eventCount: 1 },
    },
    silka_run_fork: {
      runId: eventId, sourceRunId: eventId, atEventId: eventId, projectSessionId: eventId,
      eventCount: 1, includedEventIds: [eventId], stateHash: 'a'.repeat(64),
      forkedFrom: { runId: eventId, eventId, stateHash: 'b'.repeat(64),
        at: '2026-01-01T00:00:00.000Z', eventCount: 1 },
    },
    silka_run_replay: {
      runId: eventId, projectSessionId: eventId, atEventId: eventId, stateHash: 'a'.repeat(64),
      steps: [{
        index: 0, eventId, source: 'runtime', kind: null, stateHash: 'a'.repeat(64),
        settledCount: 0, currentCheckpointIndex: 0,
        nextAction: { action: 'noop', state: 'waiting-decision', checkpointIndex: 0, reason: 'decision-pending' },
        checkpoints: [{ index: 0, receiptEventId: eventId, decisionEventId: null, status: 'waiting-decision' }],
      }],
      final: {
        runId: eventId, projectSessionId: eventId, atEventId: eventId, eventCount: 1,
        includedEventIds: [eventId],
        receipts: [{ index: 0, eventId, journalIndex: 0, status: 'completed', exitCode: 0,
          execution: 'exited', sessionId: 'session-1' }],
        decisions: [],
        checkpoints: [{ index: 0, receiptEventId: eventId, decisionEventId: null, status: 'waiting-decision' }],
        settledCount: 0, currentCheckpointIndex: 0,
        nextAction: { action: 'noop', state: 'waiting-decision', checkpointIndex: 0, reason: 'decision-pending' },
        pendingParticipantEvents: [], stateHash: 'a'.repeat(64),
      },
    },
    silka_run_self_edit_propose: {
      proposalId: eventId, runId: eventId, projectSessionId: eventId, kind: 'prompt',
      target: 'prompt.resultFormat', state: 'proposed', createdAt: '2026-01-01T00:00:00.000Z',
      baseHash: 'a'.repeat(64), authorId: 'alice', supersedes: null,
    },
    silka_run_self_edits: {
      projectSessionId: eventId, runId: eventId,
      proposals: [{
        proposalId: eventId, runId: eventId, kind: 'prompt', target: 'prompt.resultFormat',
        state: 'accepted', createdAt: '2026-01-01T00:00:00.000Z', authorId: 'alice',
        score: 1, applied: true, rolledBack: false,
      }],
    },
    silka_run_self_edit_apply: {
      proposalId: eventId, runId: eventId, projectSessionId: eventId, kind: 'prompt',
      target: 'prompt.resultFormat', state: 'accepted', applied: true, alreadyApplied: false,
      appliedAt: '2026-01-01T00:00:00.000Z', previousHash: 'b'.repeat(64),
    },
    silka_run_self_edit_rollback: {
      proposalId: eventId, runId: eventId, projectSessionId: eventId, kind: 'prompt',
      target: 'prompt.resultFormat', state: 'rolled-back', rolledBack: true,
      alreadyRolledBack: false, rolledBackAt: '2026-01-01T00:00:00.000Z',
    },
    silka_run_request_approval: {
      approvalId: eventId, projectSessionId: eventId, runId: eventId, actionKind: 'spend',
      targetKeyHash: 'a'.repeat(64), requestedBy: 'alice', requestedAt: '2026-01-01T00:00:00.000Z',
      state: 'pending', decidedBy: null, decidedAt: null, ttlMs: 900000,
      expiresAt: '2026-01-01T00:15:00.000Z', consumedAt: null, created: true,
    },
    silka_run_decide_approval: {
      approvalId: eventId, projectSessionId: eventId, runId: null, actionKind: 'merge',
      targetKeyHash: 'b'.repeat(64), requestedBy: 'alice', requestedAt: '2026-01-01T00:00:00.000Z',
      state: 'approved', decidedBy: 'dave', decidedAt: '2026-01-01T00:01:00.000Z', ttlMs: 900000,
      expiresAt: '2026-01-01T00:15:00.000Z', consumedAt: null, alreadyDecided: false,
    },
    silka_run_list_approvals: {
      projectSessionId: eventId, runId: null,
      approvals: [{
        approvalId: eventId, projectSessionId: eventId, runId: eventId, actionKind: 'delegate',
        targetKeyHash: 'c'.repeat(64), requestedBy: 'alice', requestedAt: '2026-01-01T00:00:00.000Z',
        state: 'approved', decidedBy: 'dave', decidedAt: '2026-01-01T00:01:00.000Z', ttlMs: 60000,
        expiresAt: '2026-01-01T00:01:00.000Z', consumedAt: '2026-01-01T00:02:00.000Z',
      }],
    },
    silka_run_budget_state: {
      runId: eventId, projectSessionId: eventId, budget: { maxTurns: 3 }, hasBudget: true,
      spend: { turns: 1, wallMs: 1200, tokensReported: null, tokensState: 'unmeasurable', receipts: 1, reportedReceipts: 0 },
      dimensions: {
        turns: { limit: 3, spent: 1, state: 'within' },
        wall: { limit: null, spent: 1200, state: 'unconfigured' },
        tokens: { limit: 50, spent: null, state: 'unmeasurable' },
      },
      exhausted: false, exhaustReason: null, paused: false, pause: null,
    },
    silka_run_set_budget: {
      runId: eventId, projectSessionId: eventId, budget: { maxTurns: 5 }, hasBudget: true,
      spend: { turns: 2, wallMs: null, tokensReported: null, tokensState: 'unmeasurable', receipts: 1, reportedReceipts: 0 },
      dimensions: {
        turns: { limit: 5, spent: 2, state: 'within' },
        wall: { limit: null, spent: null, state: 'unconfigured' },
        tokens: { limit: null, spent: null, state: 'unconfigured' },
      },
      exhausted: false, exhaustReason: null, paused: false, pause: null, resumed: true,
    },
    silka_run_mark_budget_paused: {
      runId: eventId, projectSessionId: eventId, budget: { maxTurns: 2 }, hasBudget: true,
      spend: { turns: 2, wallMs: 900, tokensReported: null, tokensState: 'unmeasurable', receipts: 1, reportedReceipts: 0 },
      dimensions: {
        turns: { limit: 2, spent: 2, state: 'exhausted' },
        wall: { limit: null, spent: 900, state: 'unconfigured' },
        tokens: { limit: null, spent: null, state: 'unconfigured' },
      },
      exhausted: true, exhaustReason: 'turns', paused: true,
      pause: { reason: 'turns', at: '2026-01-01T00:00:00.000Z', spend: { turns: 2, wallMs: 900, tokensReported: null } },
      alreadyPaused: false,
    },
    silka_run_semantic_cache_lookup: {
      hit: true, key: 'a'.repeat(64), eventId, runId: eventId, receiptEventId: eventId,
      artifactRef: null, expiresAt: null,
    },
    silka_run_semantic_cache_store: {
      cached: true, key: 'b'.repeat(64), eventId, runId: eventId,
      artifactRef: null, expiresAt: null,
    },
    silka_run_diff: {
      stateHashA: 'a'.repeat(64), stateHashB: 'b'.repeat(64), commonPrefixLength: 1,
      addedEvents: { onlyInA: [{ eventId, source: 'runtime', kind: null }], onlyInB: [] },
      changedReceipts: [{ index: 1, eventIdA: eventId, eventIdB: eventId,
        receiptHashA: 'c'.repeat(64), receiptHashB: 'd'.repeat(64) }],
      decisionChanges: [{ index: 2, eventIdA: eventId, eventIdB: eventId,
        decisionHashA: 'e'.repeat(64), decisionHashB: null }],
    },
  };
  const byName = Object.fromEntries(contract.tools.map((t) => [t.name, t]));
  for (const [name, fixture] of Object.entries(fixtures)) {
    assert.deepEqual(validateSubset(fixture, byName[name].outputSchema), [], `${name} fixture should be valid`);
  }
  // Negative controls: the subset validator must actually reject bad values.
  assert.ok(validateSubset({ eventId: 'not-a-uuid' }, byName.silka_run_send.outputSchema).length > 0);
  assert.ok(validateSubset({ state: 'bogus', eventId }, byName.silka_run_evidence.outputSchema).length > 0);
  assert.ok(validateSubset({ items: [], nextCursor: null }, byName.silka_run_inbox.outputSchema).length > 0);
});

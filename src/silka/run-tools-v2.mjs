// Shared JSON Schema fragments for the v2 MCP wire contract.
/** @param {Record<string, unknown>} properties @param {string[]} [required] @param {unknown[]} [allOf] */
function closed(properties, required, allOf) {
  return {
    type: 'object', additionalProperties: false, properties,
    ...(required && { required }), ...(allOf && { allOf }),
  };
}

/** @param {Record<string, unknown>} properties */
function requiredObject(properties) {
  return closed(properties, Object.keys(properties));
}

/** @param {unknown} items */
const arrayOf = (items) => ({ type: 'array', items });

const str = { type: 'string' };
const bool = { type: 'boolean' };
const integer = { type: 'integer' };
const nullableString = { type: ['string', 'null'] };
const nullableInt = { type: ['integer', 'null'] };
const nullableNumber = { type: ['number', 'null'] };
const count = { type: 'integer', minimum: 0 };
const positiveInt = { type: 'integer', minimum: 1 };
const nonempty = { type: 'string', minLength: 1 };
const text = { type: 'string', minLength: 1, maxLength: 12000 };
const label = { type: 'string', minLength: 1, maxLength: 512 };
const uuid = { type: 'string', pattern: '^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$' };
const nullableUuid = { type: ['string', 'null'], pattern: uuid.pattern };
const identifier = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$' };
const sha256 = { type: 'string', pattern: '^[0-9a-f]{64}$' };
const nullableSha256 = { type: ['string', 'null'], pattern: sha256.pattern };
const operationKey = { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,128}$' };

const source = { enum: ['participant', 'runtime', 'system'] };
const editKind = { enum: ['prompt', 'tool-config', 'harness-config'] };
const approvalState = { enum: ['pending', 'approved', 'denied', 'expired'] };
const grantRole = { enum: ['viewer', 'editor', 'coordinator', 'owner'] };
const access = { enum: ['read-only', 'workspace-write'] };
const role = { enum: ['plan', 'implement', 'review'] };
const budgetMetric = requiredObject({ limit: nullableInt, spent: nullableInt, state: str });
const runBudget = closed({ maxTurns: positiveInt, maxWallMs: positiveInt, maxTokensReported: positiveInt });
const variantBudget = closed({ maxTurns: positiveInt, maxWallMs: positiveInt });
const spend = requiredObject({
  turns: integer, wallMs: nullableInt, tokensReported: nullableInt,
  tokensState: { enum: ['unmeasurable', 'partial', 'reported'] },
  receipts: integer, reportedReceipts: integer,
});
const budgetMetrics = requiredObject({ turns: budgetMetric, wall: budgetMetric, tokens: budgetMetric });
const budgetState = {
  runId: str, projectSessionId: str, budget: runBudget, hasBudget: bool, spend,
  dimensions: budgetMetrics, exhausted: bool,
  exhaustReason: { enum: ['turns', 'wall-clock', 'tokens-reported', null] },
  paused: bool,
  pause: {
    type: ['object', 'null'], additionalProperties: false,
    properties: { reason: str, at: str, spend: { type: 'object' } },
    required: ['reason', 'at', 'spend'],
  },
};
const decision = closed({
  commentId: positiveInt, draftSha256: sha256, criterion: text, rationale: text,
  reference: text, verification: text, acceptedAt: nonempty,
}, ['commentId', 'draftSha256', 'criterion', 'acceptedAt']);
const runProject = closed({ runId: identifier, projectSessionId: uuid }, ['runId']);
const wake = closed({ cron: str, onMessageToDot: bool, onFileChange: arrayOf(str) }, ['onMessageToDot']);
const schedulerState = requiredObject({
  lastAdvancedAt: nullableString, readySince: nullableString,
  fileSnapshots: { type: 'object', additionalProperties: nullableNumber },
  lastCronFireMinute: nullableInt, lastMessageEventId: nullableString,
});
const wakeInput = closed({
  cron: { type: 'string', minLength: 1, maxLength: 128 },
  onMessageToDot: bool,
  onFileChange: { type: 'array', items: label, maxItems: 32 },
});
const clientMeta = closed({ clientName: str, cursor: str });
const snapshotRef = requiredObject({ runId: str, eventId: uuid, stateHash: sha256, at: str, eventCount: count });
const checkpoint = requiredObject({
  index: count, receiptEventId: nullableUuid, decisionEventId: nullableUuid,
  status: { enum: ['settled', 'waiting-decision', 'waiting-worker', 'complete', 'needs-correction'] },
});
const eventRef = requiredObject({ eventId: uuid, source, kind: nullableString });

/**
 * @param {string} name @param {string} description @param {ReturnType<typeof closed>} inputSchema
 * @param {ReturnType<typeof closed>} outputSchema
 */
function tool(name, description, inputSchema, outputSchema) {
  return { name, description, inputSchema, outputSchema };
}

const tools = [
  tool('silka_run_inbox',
    'Read updates and verified status for a run.',
    closed({ runId: identifier, after: nonempty, limit: positiveInt }, ['runId']),
    requiredObject({
      items: arrayOf(closed({
        eventId: uuid, source,
        kind: { const: 'project-ready' },
        text: nonempty,
        receipt: closed({
          execution: { enum: ['not_observed', 'exited', 'signaled', 'blocked', 'terminal_unknown'] },
          exitCode: nullableInt,
          verification: { enum: ['not_verified', 'passed', 'failed', 'stale'] },
          scope: nonempty,
          tokensReported: { type: ['integer', 'null'], minimum: 0 },
        }, ['execution', 'exitCode', 'verification'], [{
            if: {
              properties: {
                execution: { enum: ['not_observed', 'signaled', 'blocked', 'terminal_unknown'] },
              },
            },
            then: { properties: { exitCode: { type: 'null' } } },
          }, {
            if: { properties: { verification: { enum: ['passed', 'failed', 'stale'] } } },
            then: { required: ['scope'] },
          }]),
        to: identifier, replyTo: uuid, decision,
      }, ['eventId', 'source', 'text'], [{
          if: { properties: { source: { enum: ['participant', 'system'] } } },
          then: { not: { required: ['receipt'] } },
        }, {
          if: { properties: { source: { const: 'system' } } },
          then: { required: ['kind'] },
          else: { not: { required: ['kind'] } },
        }])),
      nextCursor: nullableString, hasMore: bool,
    })),
  tool('silka_run_send',
    'Send text to a run or reply to an event.',
    closed({ runId: identifier, text: nonempty, to: identifier, replyTo: uuid }, ['runId', 'text']),
    requiredObject({ eventId: uuid })),
  tool('silka_run_accept_decision',
    'Accept a coordinator decision bound to one runtime receipt. One-time per receipt: an identical replay returns the same acceptance and a different payload is rejected. Acceptance is coordinator-side and queues no Dot wake.',
    closed({
      runId: identifier, eventId: uuid, commentId: positiveInt, draftSha256: sha256,
      criterion: text, rationale: text, reference: text, verification: text,
    }, ['runId', 'eventId', 'commentId', 'draftSha256', 'criterion']),
    requiredObject({ eventId: uuid, accepted: bool, alreadyAccepted: bool, queued: bool })),
  tool('silka_run_evidence',
    'Request detailed evidence for an event when needed.',
    closed({ eventId: uuid, detail: { enum: ['execution', 'verification', 'both'] } }, ['eventId']),
    closed({
      state: { enum: ['found', 'pending', 'unavailable'] },
      eventId: uuid,
      execution: { type: 'object' },
      verification: { type: 'object' },
      decision: closed({
        state: { const: 'accepted' },
        eventId: uuid, commentId: positiveInt, draftSha256: sha256, criterion: text,
        rationale: text, reference: text, verification: text, acceptedAt: nonempty,
      }, ['state', 'eventId', 'commentId', 'draftSha256', 'criterion', 'acceptedAt']),
    }, ['state', 'eventId'], [{
        if: { properties: { state: { const: 'found' } } },
        then: { anyOf: [{ required: ['execution'] }, { required: ['verification'] }] },
        else: { not: { anyOf: [{ required: ['execution'] }, { required: ['verification'] }] } },
      }])),
  tool('silka_run_spawn_variants',
    'Reserve N sibling worker variants of one checkpoint with deterministic idempotency keys (baseKey + \':v\' + index). Reservations only: launch each variant afterwards through silka_delegate with the returned keys. Replaying with the same shape returns the same rows; a different shape for an already-spawned checkpoint is rejected.',
    closed({
      runId: identifier, projectSessionId: uuid, checkpointIndex: count,
      count: { type: 'integer', minimum: 2, maximum: 8 },
      budget: variantBudget, baseKey: operationKey,
    }, ['runId', 'projectSessionId', 'checkpointIndex', 'count']),
    closed({
      runId: str, checkpointIndex: count,
      count: { type: 'integer', minimum: 2, maximum: 8 },
      baseKey: str, alreadySpawned: bool,
      variants: arrayOf(closed({
        index: count, idempotencyKey: operationKey, followupId: sha256, created: bool,
        budget: variantBudget, exhausted: bool, sessionId: nullableString,
      }, ['index', 'idempotencyKey', 'followupId', 'created'])),
    }, ['runId', 'checkpointIndex', 'count', 'variants'])),
  tool('silka_run_variants',
    'List the spawned variants of one checkpoint (budget, exhausted state, resolved session) plus the recorded winner selection, if any. Losing variants stay listed with their receipts intact.',
    requiredObject({ runId: identifier, checkpointIndex: count }),
    requiredObject({
      runId: str, checkpointIndex: count,
      variants: arrayOf(closed({
        index: count, followupId: sha256, idempotencyKey: operationKey,
        checkpointIndex: count, count: integer, budget: variantBudget, spawnedAt: str,
        exhausted: bool,
        exhaustReason: { enum: ['turns', 'wall-clock'] },
        exhaustedAt: str, sessionId: nullableString,
      }, ['index', 'followupId', 'idempotencyKey', 'exhausted'])),
      selection: {
        type: ['object', 'null'], additionalProperties: false,
        properties: { winnerIndex: count, followupId: sha256, checkpointIndex: count, selectedAt: str },
        required: ['winnerIndex', 'followupId', 'checkpointIndex', 'selectedAt'],
      },
    })),
  tool('silka_run_select_variant',
    'Record the winning variant of a checkpoint exactly once. An identical replay returns the same winner; a different winner is rejected. Exhausted variants can never be selected. The mission supervisor calls this only after its injected verify passes, in lowest-index order.',
    requiredObject({
      runId: identifier, projectSessionId: uuid, checkpointIndex: count,
      winnerIndex: { type: 'integer', minimum: 0, maximum: 7 },
    }),
    requiredObject({
      winnerIndex: count, followupId: sha256, checkpointIndex: count, selectedAt: str,
      alreadySelected: bool,
    })),
  tool('silka_run_mark_variant_exhausted',
    'Record a variant as budget-exhausted when observed turns or wall time exceed its stored budget. The budget is rechecked server-side: within-budget observations record nothing. Exhausted variants receive no further sends and can never be selected.',
    closed({
      runId: identifier, projectSessionId: uuid, checkpointIndex: count,
      index: { type: 'integer', minimum: 0, maximum: 7 },
      turnCount: count, wallMs: count,
    }, ['runId', 'projectSessionId', 'checkpointIndex', 'index']),
    closed({
      exhausted: bool, alreadyExhausted: bool, index: count, checkpointIndex: count,
      exhaustReason: { enum: ['turns', 'wall-clock'] },
      turnCount: count, wallMs: count,
    }, ['exhausted', 'alreadyExhausted', 'index', 'checkpointIndex'])),
  tool('silka_run_memory_write',
    'Write one factual memory entry for a run. The fact lands in the project\'s existing memory store with run provenance (run, project, source event, actor, scope) and is indexed for silka_run_memory_search. With an operation id, an identical replay returns the same fact. A broken memory ledger rejects the write; nothing is reported saved.',
    closed({
      runId: identifier, eventId: uuid,
      text: { type: 'string', minLength: 1, maxLength: 8000 },
      type: { enum: ['decisión', 'aprendizaje', 'preferencia'] },
      tags: arrayOf({ type: 'string', maxLength: 256 }),
      actor: { type: 'string', minLength: 1, maxLength: 64 },
      scope: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$' },
    }, ['runId', 'text']),
    requiredObject({
      factId: str, runId: str, projectSessionId: str, eventId: nullableUuid,
      kind: { const: 'fact' },
      createdAt: str, replayed: bool,
    })),
  tool('silka_run_memory_search',
    'Lexical search over facts indexed for authorized runs: distinct query-token overlap over fact text, then recency. Each hit carries its provenance (run, source event, project, actor, scope). Superseded facts are excluded unless includeSuperseded is set. A foreign project or run reports state unavailable with no hits. Facts or index rows lost across the two stores are reported in dangling, never silently dropped.',
    closed({
      query: label, projectSessionId: uuid, runId: identifier,
      scope: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$' },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
      includeSuperseded: bool,
    }, ['query']),
    requiredObject({
      state: { enum: ['found', 'unavailable'] },
      items: arrayOf(requiredObject({
        factId: str, text: str,
        type: { enum: ['decisión', 'aprendizaje', 'preferencia'] },
        kind: { enum: ['fact', 'summary'] },
        score: { type: 'number' },
        createdAt: str, superseded: bool, supersededBy: nullableString,
        provenance: requiredObject({
          runId: str, eventId: nullableUuid, projectSessionId: str, actor: str,
          scope: str, at: str,
        }),
      })),
      dangling: arrayOf(requiredObject({
        factId: str,
        kind: { enum: ['index-without-fact', 'fact-without-index'] },
        runId: nullableString, projectSessionId: nullableString, eventId: nullableString,
      })),
    })),
  tool('silka_run_summarize_run',
    'Derive a deterministic summary (at most 1024 bytes, no model call) from the run\'s own events — mission, settled checkpoints, receipts, accepted decisions, pending — and store it as a summary fact pointing at its source events. Idempotent per run state: summarizing an unchanged run returns the same summary; a changed run supersedes the previous summary.',
    runProject,
    requiredObject({
      factId: str, runId: str, projectSessionId: str,
      kind: { const: 'summary' },
      eventId: nullableUuid,
      sourceEventIds: arrayOf(uuid),
      stateHash: sha256, created: bool, supersededFactId: nullableString,
      textBytes: count,
    })),
  tool('silka_run_memory_state',
    'Derived memory state for one run: count of indexed, resolvable, non-superseded facts, the latest summary fact and the last event it covers, and the dangling count. Foreign runs are rejected like run reads.',
    runProject,
    requiredObject({
      state: { const: 'found' },
      runId: str, projectSessionId: str, factsCount: count,
      lastSummaryEventId: nullableUuid,
      summaryFactId: { type: ['string', 'null'], pattern: '^[A-Za-z0-9_-]{1,64}$' },
      danglingCount: count,
    })),
  tool('silka_run_list_scheduler_runs',
    'Discover the runs of one authorized project for the multi-mission scheduler: each run\'s stored priority/wake config (defaults with hasConfig=false for runs opened before scheduler fields existed) plus its durable scheduler state (lastAdvancedAt, readySince, watched-file mtime snapshots, last cron fire minute, last Dot message event). Read-only; foreign projects are rejected.',
    requiredObject({ projectSessionId: uuid }),
    requiredObject({
      projectSessionId: str,
      runs: arrayOf(requiredObject({
        runId: str, projectSessionId: str, priority: integer, wake, hasConfig: bool,
        state: schedulerState,
      })),
    })),
  tool('silka_run_update_scheduler_state',
    'Patch one run\'s durable scheduler state (lastAdvancedAt, readySince, watched-file mtime snapshots merged per path, last cron fire minute, last Dot message event) inside the run store transaction. Unchanged patches write nothing. Used by the multi-mission scheduler tick; values are revalidated server-side.',
    closed({
      runId: identifier,
      lastAdvancedAt: { type: ['string', 'null'], maxLength: 64 },
      readySince: { type: ['string', 'null'], maxLength: 64 },
      fileSnapshots: { type: 'object', additionalProperties: nullableNumber },
      lastCronFireMinute: { type: ['integer', 'null'], minimum: 0 },
      lastMessageEventId: nullableUuid,
    }, ['runId']),
    requiredObject({ runId: str, state: schedulerState })),
  tool('silka_run_set_scheduler_config',
    'Seed or replace one run\'s scheduler config (priority and/or wake triggers) durably on the run record, revalidating the same strict rules as silka_run_open. This is the seed path for runs opened before open() carried scheduler fields.',
    closed({
      runId: identifier,
      priority: { type: 'integer', minimum: -1000, maximum: 1000 },
      wake: wakeInput,
    }, ['runId']),
    requiredObject({ runId: str, priority: integer, wake })),
  tool('silka_run_heartbeat_presence',
    'Record a presence heartbeat (TTL 60s) for this participant in an authorized project, optionally scoped to a run. The claimed participantId is a display identity recorded beside the connector actor (selfAsserted when they differ, or when meta.clientName is auto-filled from the MCP client name); authorization always uses the connector actor, never the claim. meta.cursor is an opaque bounded token surfaced verbatim by list_presence.',
    closed({
      participantId: identifier, projectSessionId: uuid, runId: identifier,
      role: grantRole,
      meta: closed({ clientName: { type: 'string', minLength: 1, maxLength: 128 }, cursor: identifier }),
    }, ['projectSessionId']),
    closed({
      participantId: str, effectiveParticipantId: str, actor: nullableString,
      selfAsserted: bool, projectSessionId: str, runId: nullableString,
      role: nullableString, lastSeenAt: str, firstSeen: bool, meta: clientMeta,
    }, ['participantId', 'effectiveParticipantId', 'actor', 'selfAsserted', 'projectSessionId', 'runId', 'role', 'lastSeenAt', 'firstSeen'])),
  tool('silka_run_list_presence',
    'List non-expired presence rows (TTL 60s) for an authorized project, optionally scoped to a run (project-scoped rows included). A foreign project or run reports state unavailable with no rows. Expired rows are pruned lazily on read.',
    closed({ projectSessionId: uuid, runId: identifier }, ['projectSessionId']),
    requiredObject({
      state: { enum: ['found', 'unavailable'] },
      projectSessionId: str, runId: nullableString,
      participants: arrayOf(closed({
        participantId: str, effectiveParticipantId: str, actor: nullableString,
        selfAsserted: bool, projectSessionId: str, runId: nullableString,
        role: nullableString, lastSeenAt: str, meta: clientMeta,
      }, ['participantId', 'effectiveParticipantId', 'actor', 'selfAsserted', 'projectSessionId', 'runId', 'role', 'lastSeenAt'])),
    })),
  tool('silka_run_grant',
    'Grant a per-run role (viewer|editor|coordinator|owner) to an effective participantId. Transitional rule: on a run with no grants yet (legacy mode) the project-authorized grantor acts and is seeded as owner; once any grant exists only owners may grant. Authorization uses the caller\'s connector actor; participantId here names the grantee\'s effective id (their connector actor), not a display claim.',
    closed({
      runId: identifier, participantId: identifier, role: grantRole,
      byParticipantId: identifier,
    }, ['runId', 'participantId', 'role']),
    requiredObject({
      runId: str, projectSessionId: str, participantId: str, role: str,
      grantedBy: nullableString, created: bool, seededOwner: bool,
    })),
  tool('silka_run_revoke_grant',
    'Revoke one participant\'s per-run role grant (owners only; the last owner cannot be revoked). Revoking a missing grant is a no-op reporting revoked false. Legacy runs with no grants have nothing to revoke.',
    closed({ runId: identifier, participantId: identifier, byParticipantId: identifier }, ['runId', 'participantId']),
    requiredObject({
      runId: str, projectSessionId: str, participantId: str, role: nullableString,
      revoked: bool,
    })),
  tool('silka_run_list_grants',
    'List one run\'s role grants plus its current holder claim (holderId, holderSince, live within the 60s presence TTL). A run with no grants is in legacy mode: every project-authorized participant keeps today\'s rights.',
    requiredObject({ runId: identifier }),
    requiredObject({
      runId: str, projectSessionId: str,
      grants: arrayOf(requiredObject({ participantId: str, role: grantRole, grantedBy: nullableString, grantedAt: str })),
      holder: requiredObject({ holderId: nullableString, holderSince: nullableString, live: bool }),
    })),
  tool('silka_run_takeover',
    'CAS-claim the run\'s coordinator holder (owners only once grants exist; legacy-authorized before). Succeeds when no holder exists, the holder expired by the 60s TTL, expectedHolderId matches the live holder, or the caller already holds it. A live holder otherwise denies with E_HELD (\'held by X since T\') and writes nothing. A transfer appends one takeover event to the run inbox. The new holder is the caller\'s effective id (connector actor), not the claimed participantId.',
    closed({ runId: identifier, participantId: identifier, expectedHolderId: identifier }, ['runId']),
    requiredObject({
      runId: str, projectSessionId: str, holderId: str, previousHolderId: nullableString,
      holderSince: str, eventId: nullableUuid, alreadyHolder: bool,
    })),
  tool('silka_run_snapshot',
    'Capture a self-contained snapshot of one run\'s journal up to an optional event cursor: full event records, included event ids, and a canonical stateHash (sha256 over the journal projection — source/kind/destination, reply position, text hash, receipt summary, decision hash). Read-only; foreign runs report unavailable. The snapshot object is the input replay/diff work from, locally or after JSON transport; the journal itself is never rewritten.',
    closed({ runId: identifier, eventId: uuid }, ['runId']),
    closed({
      runId: str, projectSessionId: uuid, atEventId: nullableUuid,
      includedEventIds: arrayOf(uuid),
      stateHash: sha256, capturedAt: str,
      events: arrayOf(closed({
        runId: str, at: str, actor: nullableString,
        view: closed({
          eventId: uuid, source, kind: str, text: nonempty,
          receipt: closed({
            execution: { enum: ['not_observed', 'exited', 'signaled', 'blocked', 'terminal_unknown'] },
            exitCode: nullableInt,
            verification: { enum: ['not_verified', 'passed', 'failed', 'stale'] },
            scope: nonempty,
            tokensReported: { type: ['integer', 'null'], minimum: 0 },
          }, ['execution', 'exitCode', 'verification']),
          to: identifier, replyTo: uuid, decision,
        }, ['eventId', 'source', 'text']),
        receipt: { type: 'object' },
      }, ['runId', 'at', 'view'])),
      forkedFrom: snapshotRef,
    }, ['runId', 'projectSessionId', 'atEventId', 'includedEventIds', 'stateHash', 'capturedAt', 'events'])),
  tool('silka_run_fork',
    'Fork a run at an exact journal event: create a new run in the same project whose initial journal is the source prefix up to that event (event ids remapped, replies re-pointed, receipts copied), marked with forkedFrom provenance {runId,eventId,stateHash}. Coordinator-tier on the source (legacy mode passes before any grants); grants carry onto the fork, the source holder claim does not. The source run is never modified. Editing state means fork plus a corrective participant event on the fork — history is append-only and never rewritten. With an operation id, an identical replay returns the same fork.',
    closed({
      sourceRunId: identifier, atEventId: uuid, projectSessionId: uuid,
      participantId: identifier,
      priority: { type: 'integer', minimum: -1000, maximum: 1000 },
      wake: wakeInput,
    }, ['sourceRunId', 'atEventId']),
    requiredObject({
      runId: str, sourceRunId: str, atEventId: uuid, projectSessionId: uuid,
      eventCount: count,
      includedEventIds: arrayOf(uuid),
      stateHash: sha256, forkedFrom: snapshotRef,
    })),
  tool('silka_run_replay',
    'Deterministically re-derive a run\'s state step by step from its journal prefix (up to an optional event cursor): each step re-runs checkpoint settlement (receipts ordinally, decisions by reply, last planned checkpoint by the default verify), pending participant events, and the predicted supervisor next action. Read-only — a live run is never mutated. Replaying a snapshot prefix reproduces that snapshot\'s stateHash exactly. Results carry ids and hashes only, never event texts. checkpointCount bounds the plan when known.',
    closed({
      runId: identifier, atEventId: uuid,
      checkpointCount: { type: 'integer', minimum: 1, maximum: 32 },
    }, ['runId']),
    requiredObject({
      runId: str, projectSessionId: str, atEventId: nullableUuid, stateHash: sha256,
      steps: arrayOf(requiredObject({
        index: count, eventId: uuid, source, kind: nullableString, stateHash: sha256,
        settledCount: count, currentCheckpointIndex: nullableInt,
        nextAction: {
          type: ['object', 'null'], additionalProperties: false,
          properties: {
            action: { enum: ['delegate', 'publish', 'noop'] },
            state: str, checkpointIndex: count, reason: str,
          },
          required: ['action', 'state', 'checkpointIndex'],
        },
        checkpoints: arrayOf(checkpoint),
      })),
      final: requiredObject({
        runId: nullableString, projectSessionId: nullableString, atEventId: nullableUuid,
        eventCount: count,
        includedEventIds: arrayOf(uuid),
        receipts: arrayOf(closed({
          index: count, eventId: uuid, journalIndex: count, status: nullableString,
          exitCode: nullableInt, execution: nullableString, sessionId: nullableString,
          tokensReported: { type: ['integer', 'null'], minimum: 0 },
        }, ['index', 'eventId', 'journalIndex', 'status', 'exitCode', 'execution', 'sessionId'])),
        decisions: arrayOf(requiredObject({
          eventId: uuid, replyToEventId: nullableUuid, journalIndex: count,
          receiptIndex: nullableInt, commentId: nullableInt, draftSha256: nullableSha256,
          criterionHash: sha256,
        })),
        checkpoints: arrayOf(checkpoint),
        settledCount: count, currentCheckpointIndex: nullableInt,
        nextAction: {
          type: ['object', 'null'], additionalProperties: false,
          properties: {
            action: { enum: ['delegate', 'publish', 'noop'] },
            state: str, checkpointIndex: count, reason: str,
          },
          required: ['action', 'state', 'checkpointIndex'],
        },
        pendingParticipantEvents: arrayOf(requiredObject({ eventId: uuid, to: nullableString, replyToEventId: nullableUuid })),
        stateHash: sha256,
      }),
    })),
  tool('silka_run_diff',
    'Diff two runs (optionally at event cursors) by their canonical journal projections: common prefix length, events added on each side after divergence, same-position receipt changes and decision changes. Ids and hashes only — no event texts. Forks of one source share their copied prefix canonically despite remapped event ids.',
    closed({ runIdA: identifier, runIdB: identifier, atEventIdA: uuid, atEventIdB: uuid }, ['runIdA', 'runIdB']),
    requiredObject({
      stateHashA: sha256, stateHashB: sha256, commonPrefixLength: count,
      addedEvents: requiredObject({ onlyInA: arrayOf(eventRef), onlyInB: arrayOf(eventRef) }),
      changedReceipts: arrayOf(requiredObject({
        index: count, eventIdA: uuid, eventIdB: uuid, receiptHashA: sha256,
        receiptHashB: sha256,
      })),
      decisionChanges: arrayOf(requiredObject({
        index: count, eventIdA: uuid, eventIdB: uuid, decisionHashA: nullableSha256,
        decisionHashB: nullableSha256,
      })),
    })),
  tool('silka_run_self_edit_propose',
    'Propose a patch to this run\'s OWN prompt/tool/harness config (never Silka source, never evals/gates/grading code — those targets fail E_POLICY). Allowlisted targets: prompt.resultFormat (string), routing.<role>.<size>.models (array of model names) or .agent (string), automaticMemory (boolean). The value shape is validated server-side per target; the proposal records the live value hash (baseHash) so apply later refuses drifted values. Evaluation is library/supervisor-side (no MCP evaluate this slice: it needs an in-process eval runner). Editor role or above.',
    closed({
      runId: identifier, kind: editKind, target: operationKey,
      value: {},
      rationale: label, participantId: identifier, supersedes: uuid,
    }, ['runId', 'kind', 'target', 'value', 'rationale']),
    closed({
      proposalId: uuid, runId: str, projectSessionId: uuid, kind: editKind, target: str,
      state: { const: 'proposed' },
      createdAt: str, baseHash: sha256, authorId: str, supersedes: nullableString,
    }, ['proposalId', 'runId', 'projectSessionId', 'kind', 'target', 'state', 'createdAt', 'baseHash', 'authorId'])),
  tool('silka_run_self_edits',
    'List self-edit proposals for one run or project (newest last), optionally filtered by state. Summaries only: ids/kind/target/state/score/applied flags — patch values and rationale text stay library-side.',
    closed({
      runId: identifier, projectSessionId: uuid,
      state: { enum: ['proposed', 'evaluating', 'accepted', 'rejected', 'rolled-back'] },
    }),
    requiredObject({
      projectSessionId: str, runId: nullableString,
      proposals: arrayOf(requiredObject({
        proposalId: uuid, runId: str, kind: editKind, target: str,
        state: { enum: ['proposed', 'evaluating', 'accepted', 'rejected', 'rolled-back'] },
        createdAt: str, authorId: nullableString, score: nullableNumber, applied: bool,
        rolledBack: bool,
      })),
    })),
  tool('silka_run_self_edit_apply',
    'Apply an accepted self-edit proposal to its real target surface (prompt override store, .silka/routing.json, or silka.json automaticMemory). Refuses with E_CONFLICT when the live value drifted since the proposal (baseHash mismatch) — never blind-applies. Coordinator role or above, holder-gated like accept_decision. Replay returns the same application.',
    closed({ proposalId: uuid, participantId: identifier }, ['proposalId']),
    requiredObject({
      proposalId: uuid, runId: str, projectSessionId: str, kind: editKind, target: str,
      state: { enum: ['accepted', 'rolled-back'] },
      applied: bool, alreadyApplied: bool, appliedAt: str, previousHash: sha256,
    })),
  tool('silka_run_self_edit_rollback',
    'Roll back an applied self-edit proposal, restoring the exact previous value captured at apply time (the previous winner in the version chain, or the default). Coordinator role or above, holder-gated like accept_decision. Replay returns the same rollback.',
    closed({ proposalId: uuid, participantId: identifier, reason: { type: 'string', maxLength: 256 } }, ['proposalId']),
    requiredObject({
      proposalId: uuid, runId: str, projectSessionId: str, kind: editKind, target: str,
      state: { const: 'rolled-back' },
      rolledBack: bool, alreadyRolledBack: bool, rolledBackAt: str,
    })),
  tool('silka_run_request_approval',
    'Request a one-time human approval for a safety-policy approve-required action. Idempotent per (project, actionKind, hashed targetKey, requester): replaying a live request returns the same row. The target is hashed at rest (ids/codes only). Requesting requires editor role or above on the run when run-scoped.',
    closed({
      projectSessionId: uuid, runId: uuid,
      actionKind: { enum: ['delegate', 'send', 'publish', 'merge', 'spend', 'shell', 'file-write'] },
      targetKey: { type: 'string', minLength: 1, maxLength: 256 },
      ttlMs: { type: 'integer', minimum: 1, maximum: 86400000 },
      participantId: identifier,
    }, ['projectSessionId', 'actionKind', 'targetKey']),
    requiredObject({
      approvalId: uuid, projectSessionId: uuid, runId: nullableUuid, actionKind: str,
      targetKeyHash: sha256, requestedBy: str, requestedAt: str, state: approvalState,
      decidedBy: nullableString, decidedAt: nullableString, ttlMs: positiveInt,
      expiresAt: str, consumedAt: nullableString, created: bool,
    })),
  tool('silka_run_decide_approval',
    'Decide a pending safety approval (coordinator role or above on its run; editors cannot approve spend-class actions). An identical replay returns the same decision; a different decision is rejected. Expired approvals fail typed and authorize nothing.',
    closed({ approvalId: uuid, decision: { enum: ['approved', 'denied'] }, participantId: identifier }, ['approvalId', 'decision']),
    requiredObject({
      approvalId: uuid, projectSessionId: uuid, runId: nullableUuid, actionKind: str,
      targetKeyHash: sha256, requestedBy: str, requestedAt: str, state: approvalState,
      decidedBy: nullableString, decidedAt: nullableString, ttlMs: positiveInt,
      expiresAt: str, consumedAt: nullableString, alreadyDecided: bool,
    })),
  tool('silka_run_list_approvals',
    'List safety approvals for an authorized project (optionally one run, plus project-scoped rows). Expired approvals are lazily marked expired on read. Foreign projects/runs report an empty list.',
    closed({ projectSessionId: uuid, runId: uuid, state: approvalState }, ['projectSessionId']),
    requiredObject({
      projectSessionId: str, runId: nullableString,
      approvals: arrayOf(requiredObject({
        approvalId: uuid, projectSessionId: str, runId: nullableString, actionKind: str,
        targetKeyHash: sha256, requestedBy: str, requestedAt: str, state: approvalState,
        decidedBy: nullableString, decidedAt: nullableString, ttlMs: positiveInt,
        expiresAt: str, consumedAt: nullableString,
      })),
    })),
  tool('silka_run_budget_state',
    'Live per-run budget state derived from the run journal receipts: configured limits (turns/wall/tokens-as-reported), derived spend (tokens-reported stays null/unmeasurable when upstream reported no usage), per-dimension state, exhaustion reason and the durable pause record, if any. Read-only.',
    requiredObject({ runId: uuid }),
    requiredObject(budgetState)),
  tool('silka_run_set_budget',
    'Replace one run budget durably (coordinator+, holder-gated). A raise that no longer exhausts clears a budget pause and appends the resume event; an empty budget clears the limits. Limits are positive safe integers only; unknown keys are rejected by field name.',
    closed({ runId: uuid, budget: runBudget, participantId: identifier }, ['runId', 'budget']),
    requiredObject({
      ...budgetState,
      resumed: bool,
    })),
  tool('silka_run_mark_budget_paused',
    'Record the durable budget pause for a run whose derived spend exhausts its budget (first marking only; within budget records nothing). The mission supervisor calls this before refusing a new delegation; existing receipts stay untouched.',
    closed({ runId: uuid, projectSessionId: uuid }, ['runId']),
    requiredObject({
      ...budgetState,
      alreadyPaused: bool,
    })),
  tool('silka_run_semantic_cache_lookup',
    'Exact-hash cache lookup for an identical sub-task: key = sha256([project, whitespace-normalized task, access, role]). A hit requires the original receipt to be terminal completed with exit 0; when an artifact hash was recorded the caller-verified artifactHash must match. This is normalized-text equality only, no embeddings.',
    closed({ projectSessionId: uuid, task: text, access, role, artifactHash: sha256 }, ['projectSessionId', 'task', 'access', 'role']),
    closed({
      hit: bool, key: sha256, eventId: uuid, runId: uuid, receiptEventId: uuid,
      artifactRef: nullableString, expiresAt: nullableString,
      reason: { enum: ['absent', 'expired', 'receipt-not-successful', 'artifact-mismatch'] },
    }, ['hit', 'key'])),
  tool('silka_run_semantic_cache_store',
    'Store a successful terminal receipt in the exact-hash semantic cache (completed with exit 0 only; failures are never cached and report cached false). Optional artifactHash (sha256) and ttlMs bound how later lookups may hit.',
    closed({
      projectSessionId: uuid, task: text, access, role, eventId: uuid,
      artifactHash: sha256, ttlMs: positiveInt,
    }, ['projectSessionId', 'task', 'access', 'role', 'eventId']),
    closed({
      cached: bool, key: sha256,
      reason: { enum: ['receipt-not-successful'] },
      eventId: uuid, runId: uuid, artifactRef: nullableString, expiresAt: nullableString,
    }, ['cached', 'key'])),
];

// Expand shared fragments into independent objects for each bridge.
const wire = JSON.stringify({
  contractVersion: 2,
  title: 'Silka Persistent Runs: lightweight MCP interface',
  tools,
});

/** @returns {{ contractVersion: number, title: string, tools: import('./delegation-bridge.mjs').ToolDefinition[] }} */
export function runToolsContract() {
  return JSON.parse(wire);
}

import { runMethods } from './run-methods.mjs';
import { runToolsContract } from './run-tools-v2.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { createOpenCodeObserver, openCodeMessageId } from './opencode-observer.mjs';
import { completionTarget } from './run-followup.mjs';
import { dispatchEnsemble } from './ensemble-cli.mjs';
import { gitRun } from './tasks/git.mjs';
import { projectWorktreeExists } from './project-sessions.mjs';
import { redactSecrets } from './redact.mjs';
import { parseCharter } from './runs/ensemble-methods.mjs';
import { createPersistentRuns } from './persistent-runs.mjs';
import { silkaConfigDir } from './paths.mjs';
import { runFeatureStates } from './feature-flags.mjs';
import { createJsonlTelemetrySink, resolveTelemetryEmitter, telemetryFileFromConfig } from './telemetry.mjs';

// Keep optional transports lazy. feature-flags.test.mjs checks these schema constants for drift.
const SYNC_NODE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SYNC_TLS_CA_ENV = 'SILKA_SYNC_TLS_CA';
const A2A_KIND_NAMES = Object.freeze([
  'discover', 'delegate', 'accept', 'reject', 'result', 'question', 'decision',
]);
/**
 * @typedef {import('./delegation-bridge.mjs').SchemaProp} SchemaProp
 * @typedef {import('./delegation-bridge.mjs').ToolDefinition} ToolDefinition
 * @typedef {{ [key: string]: unknown, nodeId?: unknown, openCodeUrl?: unknown, runCompletion?: unknown, defaultBudget?: unknown }} ConnectorSettings
 * @typedef {{ sync: boolean, autosync: boolean, a2a: boolean, memory: boolean, selfEdit: boolean, snapshots: boolean, scheduler: boolean, variants: boolean, budgets: boolean }} RunFeaturesLocal
 * @typedef {{ [key: string]: unknown, runId?: string, projectSessionId?: string, state?: string, cursor?: string, nodeId?: string, deliveryDirectory?: string, participantId?: string, packet?: unknown, toNodeId?: string, expectedEpoch?: number, expectedWriterNodeId?: string, url?: string, envelope?: unknown, atEventId?: string, checkpointCount?: number, runIdA?: string, runIdB?: string, atEventIdA?: string, atEventIdB?: string, limit?: number }} RunToolArgs
 * @typedef {(args: RunToolArgs, operation?: string) => Promise<unknown> | unknown} RunAction
 * @typedef {{ requestApproval: (args: import('./persistent-runs.mjs').RequestApprovalArgs) => unknown, decideApproval: (args: import('./persistent-runs.mjs').DecideApprovalArgs) => unknown, listApprovals: (args: import('./persistent-runs.mjs').ListApprovalsArgs) => unknown, consumeApproval: (args: import('./persistent-runs.mjs').ConsumeApprovalArgs) => import('./persistent-runs.mjs').ConsumeApprovalResult }} RunApprovalsAdapter
 * @typedef {{ tools: ToolDefinition[], actions: Map<string, RunAction>, features: RunFeaturesLocal, approvals: RunApprovalsAdapter | null, telemetryEmit: import('./telemetry.mjs').TelemetryEmitterFn, reserveDelegation: ((runId: string, projectSessionId: string, idempotencyKey: string) => { followupId: string }) | undefined, reserveSendTurn: ((runId: string, projectSessionId: string, sessionId: string, turn: number) => { followupId: string }) | undefined, assertVariantSendable: (followupId: string | undefined) => boolean, assertBudgetSpendable: (followupId: string) => boolean }} RunToolsResult
 * @typedef {{ ensembleBudget?: (project:string)=>Promise<import('./ensemble-cli.mjs').Budget>, ensembleStop?: (project:string, target:Record<string, unknown>)=>Promise<unknown>, ensembleResume?: (project:string)=>Promise<unknown>, settings: ConnectorSettings, projects: import('./delegation-bridge.mjs').ProjectSessions, ensureReady: () => Promise<void>, connectorId: string, schema: (name: string, description: string, properties: Record<string, SchemaProp>, required?: string[]) => ToolDefinition, projectSessionIdProp: SchemaProp, sessionIdProp: SchemaProp }} CreateRunToolsOptions
 */

/** @param {unknown} url @returns {{ tls: { ca: Buffer } } | Record<string, never>} */
function syncFetchTlsOption(url) {
  let protocol;
  try { protocol = new URL(/** @type {string} */ (url)).protocol; } catch { return {}; }
  if (protocol !== 'https:') return {};
  const caPath = process.env[SYNC_TLS_CA_ENV];
  if (!caPath) return {};
  let ca;
  try { ca = fs.readFileSync(caPath); }
  catch {
    throw Object.assign(
      new Error('Cannot read the sync TLS CA configured by ' + SYNC_TLS_CA_ENV + '.'),
      { code: 'E_INPUT' },
    );
  }
  return { tls: { ca } };
}

/** @param {CreateRunToolsOptions} options @returns {RunToolsResult} */
export function createRunTools({ ensembleBudget, ensembleStop, ensembleResume, settings, projects, ensureReady, connectorId, schema, projectSessionIdProp, sessionIdProp }) {
  // Feature flags read once per construction (the bridge constructs run
  // tools once at startup). Default off: gated features are not exposed,
  // their modules are not imported, and their wiring is not installed.
  const features = runFeatureStates();
  // Cross-node sync node identity (run-sync.mjs): additive profile setting.
  // Unset keeps the bridge store legacy (no writer gate). While
  // SILKA_RUN_SYNC is off the setting is not read at all: no validation,
  // no writer gate allocation (legacy store, exactly as unset).
  const syncNodeId = features.sync ? settings.nodeId : undefined;
  if (syncNodeId !== undefined && (typeof syncNodeId !== 'string' || !SYNC_NODE_ID_PATTERN.test(syncNodeId))) {
    throw Object.assign(new Error('Invalid nodeId in connector settings.'), { code: 'E_INPUT' });
  }
  // Lazy first-use loaders for the separable feature modules. Each cache
  // slot fills only when its gated action is first invoked (never at
  // construction), so flags-off startup imports none of them.
  let syncModulePromise;
  let syncServerModulePromise;
  let a2aModulePromise;
  let snapshotsModulePromise;
  const loadSyncModule = () => (syncModulePromise ??= import('./run-sync.mjs'));
  const loadSyncServerModule = () => (syncServerModulePromise ??= import('./run-sync-server.mjs'));
  const loadA2AModule = () => (a2aModulePromise ??= import('./a2a-protocol.mjs'));
  const loadSnapshotsModule = () => (snapshotsModulePromise ??= import('./run-snapshots.mjs'));
  const defaultDeliveryDirectory = path.join(silkaConfigDir(), 'persistent-runs', 'delivery');
  const openCode = settings.openCodeUrl !== undefined
    ? createOpenCodeObserver(settings.openCodeUrl) : undefined;
  const destination = settings.runCompletion !== undefined
    ? completionTarget(settings.runCompletion) : undefined;
  const followEnabled = Boolean(destination);
  // Same opt-in pattern as persistentRuns/runCompletion/openCodeUrl: only an
  // explicit settings.telemetryFile (or telemetry:{file}) enables the JSONL
  // sink in this bridge process; unset keeps the default no-op sink.
  const telemetryFile = telemetryFileFromConfig(settings);
  const telemetrySink = telemetryFile ? createJsonlTelemetrySink(telemetryFile) : undefined;
  const telemetryEmit = resolveTelemetryEmitter(telemetrySink);
  const runs = createPersistentRuns({
    // Per-project default budget from the existing connector settings file
    // (settings.defaultBudget, same shape as a per-run budget; validated in
    // the store constructor with field-named errors). Absent = no default.
    ...(settings.defaultBudget !== undefined ? { defaultBudget: /** @type {import('./persistent-runs.mjs').BudgetConfigInput} */ (settings.defaultBudget) } : {}),
    ...(syncNodeId !== undefined ? { nodeId: syncNodeId } : {}),
    telemetry: telemetrySink,
    directory: path.join(silkaConfigDir(), 'persistent-runs'),
    authorize: projects.requireProject,
    observe: (projectId, sessionId) => projects.delegation(projectId).observeRuntime({ sessionId }),
    observeOpenCode: /** @type {((projectSessionId: string, sessionId: string, messageId: string) => Promise<import('./persistent-runs.mjs').ObservedInfo>) | undefined} */ (openCode && ((id, sid, mid) => openCode(projects.requireProject(id).root, sid, mid))),
    completionTarget: destination,
    findRackSession: (id, key, followupId) => projects.delegation(id).confirmedSession(key, followupId),
    // Replying to a worker question is a run-scoped send: when a follow-up
    // destination exists, reserve the exact next turn inside delegation.send
    // (after its hub lookup, before dispatch). Without a destination there
    // is no publisher to wake, so the send stays plain, as before.
    resumeWorker: (id, sessionId, turn, text, runId) => projects.delegation(id).send({ sessionId, text }, turn,
      followEnabled && runId
        ? (nextTurn, sid) => runs.reserveSendTurn(runId, id, sid, nextTurn)
        : undefined),
    actor: connectorId,
    // Run memory resolves the workspace from the authorized project root;
    // facts land in that project's existing memory store (.silka/).
    // Wired only while SILKA_RUN_MEMORY is on: while off the store has no
    // memory workspace resolver and its memory methods refuse E_POLICY.
    ...(features.memory ? { memoryWorkspaceFor: (id) => projects.requireProject(id).root } : {}),
    // Self-edit file targets (routing/recipe) resolve the same project root;
    // prompt overrides need no workspace. No runSelfEvals is injected here:
    // evaluation stays library/supervisor-side (no candidate-aware runner
    // exists in the bridge), so MCP exposes propose/list/apply/rollback.
    // Wired only while SILKA_RUN_SELFEDIT is on, same rule as memory.
    ...(features.selfEdit ? { selfEditWorkspaceFor: (id) => projects.requireProject(id).root } : {}),
  });
  const openCodeEnabled = Boolean(openCode);
  /** @type {Map<string, RunAction>} */
  const runActions = new Map();
  /**
   * Store methods are bound straight into the action map; tool args reach
   * them only after bridge-side schema validation, as with the inline
   * wrappers below.
   * @template F
   * @param {F} fn
   * @returns {RunAction}
   */
  const bindRunAction = (fn) => /** @type {RunAction} */ (fn);
  // Scheduler seed props (mission-scheduler.mjs): validated server-side
  // with field-named errors; the schema only bounds shapes (fail-closed
  // validation stays in persistent-runs, like variant budgets).
  const wakeProp = { type: 'object', additionalProperties: false, properties: {
    cron: { type: 'string', minLength: 1, maxLength: 128 },
    onMessageToDot: { type: 'boolean' },
    onFileChange: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 512 }, maxItems: 32 },
  } };
  const budgetProp = { type: 'object', additionalProperties: false, properties: {
    maxTurns: { type: 'integer', minimum: 1 },
    maxWallMs: { type: 'integer', minimum: 1 },
    maxTokensReported: { type: 'integer', minimum: 1 },
  } };
  // Cross-node sync tools (run-sync.mjs) ship as extras like halt/open
  // above: the pinned run-tools-v2 contract is unchanged. The packet
  // schema bounds the envelope (closed packet/view/decision/binding);
  // fail-closed deep validation stays in persistent-runs (the wakeProp
  // precedent) because receipt/follow-up record shapes vary by adapter
  // version — those nested objects therefore allow additional properties
  // and are validated authoritatively server-side before any claim.
  const syncNodeIdProp = { type: 'string', pattern: SYNC_NODE_ID_PATTERN.source };
  const nullableNodeIdProp = { type: ['string', 'null'], pattern: SYNC_NODE_ID_PATTERN.source };
  const nullableUuidProp = { type: ['string', 'null'], pattern: '^[0-9a-f-]{36}$' };
  const sha256Prop = { type: 'string', pattern: '^[0-9a-f]{64}$' };
  const syncTextProp = { type: 'string', minLength: 1, maxLength: 12000 };
  const syncDecisionProp = { type: 'object', additionalProperties: false, properties: {
    commentId: { type: 'integer', minimum: 1 }, draftSha256: sha256Prop,
    criterion: syncTextProp, rationale: syncTextProp, reference: syncTextProp, verification: syncTextProp,
    acceptedAt: { type: 'string', minLength: 1, maxLength: 64 },
  }, required: ['commentId', 'draftSha256', 'criterion'] };
  const syncViewReceiptProp = { type: 'object', additionalProperties: false, properties: {
    execution: { enum: ['not_observed', 'exited', 'signaled', 'blocked', 'terminal_unknown'] },
    exitCode: { type: ['integer', 'null'] },
    verification: { enum: ['not_verified', 'passed', 'failed', 'stale'] },
    scope: { type: 'string', maxLength: 256 },
    // Per-delegation upstream tokens report (complete usage only); absent
    // or null = unreported. Additive: pre-existing packets omit it.
    tokensReported: { type: ['integer', 'null'], minimum: 0 },
  }, required: ['execution', 'exitCode', 'verification'] };
  const syncBindingProp = { type: 'object', additionalProperties: false, properties: {
    adapter: { type: 'string', minLength: 1, maxLength: 64 },
    sessionId: { type: 'string', minLength: 1, maxLength: 128 },
    turn: { type: 'integer', minimum: 1 },
    messageId: { type: 'string', minLength: 1, maxLength: 128 },
  }, required: ['adapter', 'sessionId'] };
  const syncReceiptProp = { type: 'object', additionalProperties: true, properties: {
    receiptId: projectSessionIdProp, projectId: projectSessionIdProp, runId: projectSessionIdProp,
    taskId: sha256Prop, attemptId: projectSessionIdProp, binding: syncBindingProp,
    observedAt: { type: 'string', maxLength: 64 }, status: { type: 'string', maxLength: 64 },
    rackStatus: { type: 'string', maxLength: 64 }, execution: { type: 'string', maxLength: 64 },
    exitCode: { type: ['integer', 'null'] },
    tokensReported: { type: ['integer', 'null'], minimum: 0 },
    hub: { type: 'object', additionalProperties: false, properties: {
      version: { type: ['string', 'null'], maxLength: 128 },
      revision: { type: ['string', 'null'], maxLength: 128 },
      nodeId: { type: ['string', 'null'], maxLength: 128 },
    } },
  } };
  const syncEventRecordProp = { type: 'object', additionalProperties: false, properties: {
    runId: projectSessionIdProp,
    at: { type: 'string', minLength: 1, maxLength: 64 },
    actor: { type: ['string', 'null'], maxLength: 128 },
    view: { type: 'object', additionalProperties: false, properties: {
      eventId: projectSessionIdProp,
      source: { enum: ['participant', 'runtime', 'system'] },
      kind: { type: 'string', maxLength: 64 },
      text: { type: 'string', maxLength: 12000 },
      to: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$' },
      replyTo: nullableUuidProp, receipt: syncViewReceiptProp, decision: syncDecisionProp,
    }, required: ['eventId', 'source'] },
    receipt: syncReceiptProp,
  }, required: ['view'] };
  const syncPacketProp = { type: 'object', additionalProperties: false, properties: {
    schemaVersion: { type: 'integer', minimum: 1, maximum: 1 },
    kind: { const: 'silka-run-sync' },
    runId: projectSessionIdProp, projectSessionId: projectSessionIdProp, stateHash: sha256Prop,
    atEventId: nullableUuidProp,
    includedEventIds: { type: 'array', items: projectSessionIdProp },
    capturedAt: { type: 'string', minLength: 1, maxLength: 64 },
    forkedFrom: { type: 'object', additionalProperties: false, properties: {
      runId: projectSessionIdProp, eventId: projectSessionIdProp, stateHash: sha256Prop,
      at: { type: 'string', maxLength: 64 }, eventCount: { type: 'integer', minimum: 0 },
    }, required: ['runId', 'eventId', 'stateHash', 'at', 'eventCount'] },
    events: { type: 'array', items: syncEventRecordProp },
    followups: { type: 'array', items: { type: 'object', additionalProperties: true, properties: {
      id: sha256Prop, runId: projectSessionIdProp, projectSessionId: projectSessionIdProp,
      repo: { type: 'string', maxLength: 128 }, pr: { type: 'integer', minimum: 1 },
      idempotencyKey: { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,128}$' },
      kind: { enum: ['send-turn'] }, sessionId: sessionIdProp,
      turn: { type: 'integer', minimum: 1 }, messageId: { type: 'string', minLength: 1, maxLength: 128 },
      eventId: projectSessionIdProp,
    } } },
    grants: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
      participantId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$' },
      role: { enum: ['viewer', 'editor', 'coordinator', 'owner'] },
      grantedBy: { type: ['string', 'null'], pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$' },
      grantedAt: { type: ['string', 'null'], maxLength: 64 },
    }, required: ['participantId', 'role'] } },
    variants: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
      checkpointIndex: { type: 'integer', minimum: 0 },
      count: { type: 'integer', minimum: 2, maximum: 8 },
      baseKey: { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,128}$' },
      budget: { type: 'object', additionalProperties: true, properties: {
        maxTurns: { type: 'integer', minimum: 1 }, maxWallMs: { type: 'integer', minimum: 1 } } },
      spawnedAt: { type: ['string', 'null'], maxLength: 64 },
      exhausted: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
        index: { type: 'integer', minimum: 0, maximum: 7 },
        exhaustReason: { type: 'string', minLength: 1, maxLength: 64 },
        exhaustedAt: { type: ['string', 'null'], maxLength: 64 },
        exhaustedTurnCount: { type: 'integer', minimum: 0 },
        exhaustedWallMs: { type: 'integer', minimum: 0 },
      }, required: ['index', 'exhaustReason'] } },
      selection: { type: ['object', 'null'], additionalProperties: false, properties: {
        winnerIndex: { type: 'integer', minimum: 0, maximum: 7 },
        selectedAt: { type: ['string', 'null'], maxLength: 64 },
      }, required: ['winnerIndex'] },
    }, required: ['checkpointIndex', 'count', 'baseKey'] } },
    delivery: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
      followupId: sha256Prop,
      claim: { type: 'object', additionalProperties: true, properties: {
        version: { type: 'integer' }, phase: { const: 'sent' }, eventId: projectSessionIdProp,
        commentId: { type: 'integer' }, status: { type: 'string' }, binding: { type: 'string' },
      } },
    }, required: ['followupId', 'claim'] } },
    runMeta: { type: 'object', additionalProperties: false, properties: {
      createdAt: { type: ['string', 'null'], maxLength: 64 },
      schedulerConfig: { type: 'object', additionalProperties: true },
      budget: { type: 'object', additionalProperties: true },
      halted: { type: ['object', 'null'], additionalProperties: false, properties: {
        at: { type: 'string', maxLength: 64 }, by: { type: 'string', maxLength: 128 },
        reason: { type: 'string', maxLength: 256 },
      }, required: ['at', 'by'] },
    } },
    sync: { type: 'object', additionalProperties: false, properties: {
      nodeId: nullableNodeIdProp,
      exportedAt: { type: ['string', 'null'], maxLength: 64 },
      writerNodeId: nullableNodeIdProp,
      writeEpoch: { type: 'integer', minimum: 0 },
      fromEventId: nullableUuidProp,
      stateHash: sha256Prop, eventsHash: sha256Prop,
      eventCount: { type: 'integer', minimum: 0 },
    }, required: ['writeEpoch', 'stateHash', 'eventsHash', 'eventCount'] },
  }, required: ['schemaVersion', 'kind', 'runId', 'projectSessionId', 'stateHash', 'events', 'sync'] };
  // A2A protocol transport extras (a2a-protocol.mjs, like sync above: the
  // pinned contract is unchanged). The envelope schema is closed at the top
  // level; kind-specific payloads stay open here (additionalProperties) and
  // are validated authoritatively server-side by validateEnvelope — the
  // syncReceiptProp precedent for adapter-varying nested shapes. Only the
  // transport (send/inbox) is exposed: accept->dispatch execution needs the
  // hub delegate owned by delegation-bridge, which createRunTools does not
  // receive, so negotiation execution stays library-only (see spec).
  const tokenIdProp = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$' };
  const a2aEnvelopeProp = { type: 'object', additionalProperties: false, properties: {
    protocol: { const: 'silka-a2a' },
    version: { type: 'integer', minimum: 1, maximum: 1 },
    id: projectSessionIdProp,
    kind: { enum: [...A2A_KIND_NAMES] },
    from: { type: 'object', additionalProperties: false, properties: {
      nodeId: nullableNodeIdProp, participantId: tokenIdProp,
      actor: { type: ['string', 'null'], pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$' },
    }, required: ['participantId'] },
    to: { type: 'object', additionalProperties: true, properties: {
      participantId: tokenIdProp, nodeId: syncNodeIdProp, broadcast: { type: 'boolean' },
    } },
    runId: projectSessionIdProp, projectSessionId: projectSessionIdProp,
    replyTo: nullableUuidProp,
    payload: { type: 'object', additionalProperties: true },
    sentAt: { type: 'string', minLength: 1, maxLength: 64 },
    expiresAt: { type: ['string', 'null'], maxLength: 64 },
  }, required: ['protocol', 'version', 'kind', 'from', 'to', 'projectSessionId', 'payload'] };
  const exposed = [
    schema('silka_run_open', 'Open a run in an authorized project.', {
      projectSessionId: projectSessionIdProp,
      // Scheduler seeding props only while SILKA_RUN_SCHEDULER is on; the
      // open action below also strips them while off (defense in depth).
      ...(features.scheduler ? {
        priority: { type: 'integer', minimum: -1000, maximum: 1000 },
        wake: wakeProp,
      } : {}),
      budget: budgetProp,
    }, ['projectSessionId']),
    schema('silka_run_setup', 'Verify the local hub and create or recover the project setup run. Queues an optional ready notice to the locally configured destination.', {
      projectSessionId: projectSessionIdProp,
    }),
    schema('silka_run_find_setup', 'Find the existing project setup run without creating anything or sending a notice.', {
      projectSessionId: projectSessionIdProp,
    }),
    schema('silka_run_reply_worker', 'Reply to a Dot question linked to a completed worker turn and resume that worker.', {
      eventId: projectSessionIdProp, text: { type: 'string', minLength: 1, maxLength: 12000 },
    }),
    // Durable operator halt (rack-view extras, like silka_run_open above —
    // the pinned run-tools-v2 contract is unchanged by this slice; the
    // store enforces coordinator+ under grants server-side).
    schema('silka_run_halt_state', 'Read one run\'s durable halt flag: halted runs stop mission advancement (supervisor reports halted) with the journal preserved.', {
      runId: projectSessionIdProp,
    }),
    schema('silka_run_set_halted', 'Halt or resume one run\'s mission advancement durably. Coordinator+ once grants exist. Halting never kills hub worker sessions; clearing the halt resumes from the journal.', {
      runId: projectSessionIdProp,
      halted: { type: 'boolean' },
      participantId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$' },
      reason: { type: 'string', minLength: 1, maxLength: 256 },
    }, ['runId', 'halted']),
    // Cross-node sync (run-sync.mjs, extras like halt above; the pinned
    // contract is unchanged). Export is a read; import/failover require
    // coordinator+ per the multiplayer matrix, enforced server-side.
    // Listed only while SILKA_RUN_SYNC is on.
    ...(features.sync ? [
    schema('silka_run_sync_export', 'Export a run as a hash-validated sync packet (journal snapshot plus writer/epoch metadata) for import on another node. Read-only.', {
      runId: projectSessionIdProp,
      cursor: projectSessionIdProp,
      nodeId: syncNodeIdProp,
      deliveryDirectory: { type: 'string', minLength: 1, maxLength: 512 },
    }, ['runId']),
    schema('silka_run_sync_import', 'Import a sync packet: canonical-prefix merge adopting receipts/decisions/follow-ups through their one-time claims. Coordinator+; divergent or tampered packets refuse with zero writes.', {
      packet: syncPacketProp,
      participantId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$' },
      nodeId: syncNodeIdProp,
      deliveryDirectory: { type: 'string', minLength: 1, maxLength: 512 },
    }, ['packet']),
    schema('silka_run_sync_failover', 'Transfer a run writer to another node by epoch CAS: expectedEpoch must match the durable write epoch. Coordinator+.', {
      runId: projectSessionIdProp,
      toNodeId: syncNodeIdProp,
      expectedEpoch: { type: 'integer', minimum: 0 },
      expectedWriterNodeId: syncNodeIdProp,
      participantId: { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$' },
    }, ['runId', 'toNodeId', 'expectedEpoch']),
    // Network sync extras (run-sync-server.mjs): writer state is the read
    // the CLI `pull --failover` CAS is built on, and sync_fetch pulls a
    // packet from a sync server into THIS bridge store. The bearer token
    // is NEVER a tool argument: it comes only from the bridge process env
    // (SILKA_SYNC_TOKEN). Plaintext http stays loopback-only; an https URL
    // on a non-loopback host is allowed only when the bridge env configures
    // SILKA_SYNC_TLS_CA (a PEM file path read here, never a tool argument).
    schema('silka_run_writer_state', 'Read a run\'s durable single-writer state (writerNodeId, writeEpoch, this node\'s identity). Read-only.', {
      runId: projectSessionIdProp,
    }, ['runId']),
    schema('silka_run_sync_fetch', 'Fetch a sync packet from a sync server (url + runId) and import it into this store through the usual hash-validated claims. Coordinator+ on import. The bearer token comes only from the bridge environment (SILKA_SYNC_TOKEN), never from tool arguments; plaintext http URLs are loopback-only, and https URLs on non-loopback hosts require the bridge env SILKA_SYNC_TLS_CA.', {
      url: { type: 'string', minLength: 1, maxLength: 512 },
      runId: projectSessionIdProp,
    }, ['url', 'runId'])] : []),
    // A2A transport extras, listed only while SILKA_RUN_A2A is on.
    ...(features.a2a ? [
    schema('silka_a2a_send', 'Send one versioned Silka A2A message over the run journal (the only transport in this slice). The envelope schema is closed; kind payloads are validated server-side. Unknown kinds and versions above 1 refuse typed with zero writes. Negotiation execution (accept -> delegate) is library-only.', {
      envelope: a2aEnvelopeProp,
    }, ['envelope']),
    schema('silka_a2a_inbox', 'Poll A2A messages addressed to a participant (or broadcast) on one run, from a caller-held journal cursor. Re-polling an old cursor replays messages (at-least-once); dedupe by message id at consumption.', {
      runId: projectSessionIdProp,
      participantId: tokenIdProp,
      nodeId: syncNodeIdProp,
      cursor: { type: 'string', minLength: 1, maxLength: 96 },
      limit: { type: 'integer', minimum: 1, maximum: 500 },
    }, ['runId', 'participantId'])] : []),
    schema('silka_run_observe', openCodeEnabled ? 'Observe a Rack turn or an OpenCode user message.' : 'Record a completion confirmed by Rack.', {
      runId: projectSessionIdProp, projectSessionId: projectSessionIdProp, sessionId: sessionIdProp,
      turn: { type: 'integer', minimum: 1 },
      ...(openCodeEnabled ? { messageId: { type: 'string', pattern: openCodeMessageId.source } } : {}),
    }, openCodeEnabled ? ['runId', 'projectSessionId', 'sessionId'] : undefined)];
  // Scheduler seeding is flag-gated at both layers: the schema above
  // omits priority/wake while SILKA_RUN_SCHEDULER is off, and this
  // wrapper strips them if a caller passes them anyway, so no
  // schedulerConfig is ever seeded on an off-flag bridge.
  runActions.set('silka_run_open', features.scheduler ? bindRunAction(runs.open) : (args, operation) => {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return runs.open(/** @type {import('./persistent-runs.mjs').OpenArgs} */ (args), operation);
    const { priority: _priority, wake: _wake, ...rest } = /** @type {Record<string, unknown>} */ (args);
    return runs.open(/** @type {import('./persistent-runs.mjs').OpenArgs} */ (rest), operation);
  });
  if (settings.ensembles === true) {
    if (settings.ensembleCredential && destination && ensembleBudget) {
      exposed.push(schema('silka', 'Ensemble commands. Use argv ["help"] for the grammar.', {
        argv: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 5 },
      }));
      runActions.set('silka', async args => {
        const { projectSessionId } = destination;
        const row = runs.findEnsemble(projectSessionId);
        if (!row) throw Object.assign(new Error('No ensemble for this project.'), { code: 'E_NOT_FOUND' });
        const budget = await ensembleBudget(projectSessionId);
        if (budget.tree?.[0]?.id !== row.id) throw Object.assign(new Error('Wrong authority.'), { code: 'E_POLICY' });
        const group = projects.delegation(projectSessionId);
        return dispatchEnsemble(args.argv, { row, budget, board: runs.ensembleBoard,
          spawn: async (key, task) => {
            const idempotencyKey = 'ensemble:' + key;
            const { sessionId } = await group.delegateProject({ role: 'implement', access: budget.mode, idempotencyKey, task,
              acceptance: row.charter.doneWhen }, () => runs.reserveDelegation(row.rootRunId, projectSessionId, idempotencyKey));
            return { sessionId };
          },
          inspect: async (kind, sessionId) => {
            const status = await group.status({ sessionId });
            if (kind === 'evidence') return { sessionId, evidence: status.evidence ?? null };
            const project = projects.requireProject(projectSessionId);
            const file = path.join(silkaConfigDir(), 'delegation', 'shared', projectSessionId + '.json');
            const entry = Object.values(JSON.parse(fs.readFileSync(file, 'utf8')).entries).find(e => e.sessionId === sessionId);
            if (!entry || !projectWorktreeExists(project, entry)) throw Object.assign(new Error('Missing worktree.'), { code: 'E_NOT_FOUND' });
            const diff = gitRun(entry.worktreePath, ['diff', '--no-ext-diff', '--no-textconv', entry.baseCommit ?? project.baseCommit, '--']);
            if (!diff.ok) throw Object.assign(new Error('Diff unavailable.'), { code: 'E_STATE' });
            return { sessionId, diff: redactSecrets(diff.stdout) };
          },
        });
      });
      // Bound for `silka stop` and `silka resume`, deliberately not listed: agents are not offered them.
      if (ensembleStop) {
        runActions.set('silka_ensemble_stop', async (args = {}) => {
          // Without a target it stops everything, so a mistyped one must not pass.
          if (Object.keys(args).some(key => key !== 'sessionId')) throw Object.assign(new Error('Use sessionId or nothing.'), { code: 'E_INPUT' });
          return ensembleStop(destination.projectSessionId, args);
        });
      }
      if (ensembleResume) runActions.set('silka_ensemble_resume', () => ensembleResume(destination.projectSessionId));
    }

    const text = { type: 'string', minLength: 1, maxLength: 3000 };
    const pin = { type: 'string', pattern: '^(?:[a-f0-9]{40}|[a-f0-9]{64})$' };
    exposed.push(schema('silka_ensemble_open', 'Open or recover a named ensemble with an immutable charter.', {
      workspace: text, name: { ...text, maxLength: 80 }, originalRequest: { ...text, maxLength: 16000 },
      purpose: text, doneWhen: text, limits: text,
    }), schema('silka_ensemble_get', 'Read the charter and current base of an authorized ensemble.', {
      projectSessionId: projectSessionIdProp,
    }), schema('silka_ensemble_advance_base', 'Advance future tasks to the specified descendant HEAD and record the reason.', {
      projectSessionId: projectSessionIdProp, expectedBase: pin, newBase: pin, reason: text,
    }));
    runActions.set('silka_ensemble_open', async args => {
      parseCharter(args);
      const project = await projects.open({ workspace: args.workspace, name: args.name }, 'silka-ensemble');
      runs.setup({ projectSessionId: project.projectSessionId });
      return { ...runs.openEnsemble(project, args), baseCommit: project.baseCommit };
    });
    runActions.set('silka_ensemble_get', args => {
      const project = projects.requireProject(String(args.projectSessionId));
      const row = runs.findEnsemble(project.id);
      return { ensemble: row ? { ...row, baseCommit: project.baseCommit, baseHistory: project.baseHistory ?? [] } : null };
    });
    runActions.set('silka_ensemble_advance_base', args => {
      const id = String(args.projectSessionId);
      if (!runs.findEnsemble(id)) throw Object.assign(new Error('Ensemble unavailable.'), { code: 'E_NOT_FOUND' });
      return projects.advanceBase(id, args.expectedBase, args.newBase, args.reason);
    });
  }
  runActions.set('silka_run_setup', async (args) => {
    if (!args || Object.keys(args).length !== 1 || !Object.hasOwn(args, 'projectSessionId')) {
      throw Object.assign(new Error('Use projectSessionId.'), { code: 'E_INPUT' });
    }
    projects.requireProject(/** @type {string} */ (args.projectSessionId));
    await ensureReady();
    return runs.setup(/** @type {import('./persistent-runs.mjs').SetupArgs} */ (args));
  });
  runActions.set('silka_run_find_setup', (args) => ({ setup: runs.findSetup(/** @type {import('./persistent-runs.mjs').SetupArgs} */ (args)) }));
  for (const [name, method, feature] of runMethods) {
    if (!feature || features[feature]) runActions.set(name, bindRunAction(runs[method]));
  }
  runActions.set('silka_run_send', bindRunAction(runs.send));
  runActions.set('silka_run_accept_decision', bindRunAction(runs.acceptDecision));
  runActions.set('silka_run_reply_worker', bindRunAction(runs.replyWorker));
  if (features.memory) {
    runActions.set('silka_run_memory_write', bindRunAction(runs.writeMemory));
    runActions.set('silka_run_memory_search', bindRunAction(runs.searchMemory));
  }
  // Keep evaluation internal and omit patch values from the public summaries.
  if (features.selfEdit) {
    runActions.set('silka_run_self_edit_propose', bindRunAction(runs.proposeSelfEdit));
    runActions.set('silka_run_self_edits', (args) => {
      const listed = runs.listSelfEdits(args);
      return { projectSessionId: listed.projectSessionId, runId: listed.runId,
        proposals: listed.proposals.map((row) => ({
          proposalId: row.id, runId: row.runId, kind: row.kind, target: row.target,
          state: row.state, createdAt: row.createdAt, authorId: row.author?.id ?? null,
          score: row.evalResult?.score ?? null, applied: Boolean(row.appliedAt),
          rolledBack: Boolean(row.rolledBackAt),
        })) };
    });
    runActions.set('silka_run_self_edit_apply', bindRunAction(runs.applySelfEdit));
    runActions.set('silka_run_self_edit_rollback', bindRunAction(runs.rollbackSelfEdit));
  }
  runActions.set('silka_run_request_approval', bindRunAction(runs.requestApproval));
  runActions.set('silka_run_decide_approval', bindRunAction(runs.decideApproval));
  runActions.set('silka_run_list_approvals', bindRunAction(runs.listApprovals));
  // Cross-node sync (extras): bound to the run-sync wrappers so packet
  // validation, telemetry and delivery-claim transfer live in one place;
  // the store methods they call re-authorize and re-check roles/writer.
  // Bound only while SILKA_RUN_SYNC is on; run-sync/run-sync-server are
  // dynamic-imported on first action use, never at construction. While
  // off, SILKA_SYNC_TOKEN/SILKA_SYNC_TLS_CA are never read here.
  if (features.sync) {
    runActions.set('silka_run_sync_export', async (args) => {
      const { exportRun } = await loadSyncModule();
      return exportRun(runs, args.runId, {
        ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
        ...(args.nodeId !== undefined ? { nodeId: args.nodeId } : {}),
        deliveryDirectory: args.deliveryDirectory ?? defaultDeliveryDirectory,
        telemetry: telemetryEmit,
      });
    });
    runActions.set('silka_run_sync_import', async (args) => {
      const { importRun } = await loadSyncModule();
      return importRun(runs, args.packet, {
        ...(args.participantId !== undefined ? { participantId: args.participantId } : {}),
        ...(args.nodeId !== undefined ? { nodeId: args.nodeId } : syncNodeId !== undefined ? { nodeId: syncNodeId } : {}),
        deliveryDirectory: args.deliveryDirectory ?? defaultDeliveryDirectory,
        telemetry: telemetryEmit,
      });
    });
    runActions.set('silka_run_sync_failover', async (args) => {
      const { failoverRun } = await loadSyncModule();
      return failoverRun(runs, args.runId, {
        toNodeId: args.toNodeId, expectedEpoch: args.expectedEpoch,
        ...(args.expectedWriterNodeId !== undefined ? { expectedWriterNodeId: args.expectedWriterNodeId } : {}),
        ...(args.participantId !== undefined ? { participantId: args.participantId } : {}),
        telemetry: telemetryEmit,
      });
    });
    runActions.set('silka_run_writer_state', (args) => runs.writerState(/** @type {import('./persistent-runs.mjs').RunIdArgs} */ (args)));
    runActions.set('silka_run_sync_fetch', async (args) => {
      const [{ fetchSyncPacket }, { importRun }] = await Promise.all([
        loadSyncServerModule(), loadSyncModule(),
      ]);
      const packet = await fetchSyncPacket({
        baseUrl: args.url, runId: args.runId, token: process.env.SILKA_SYNC_TOKEN,
        ...syncFetchTlsOption(args.url),
      });
      return importRun(runs, packet, {
        ...(syncNodeId !== undefined ? { nodeId: syncNodeId } : {}),
        deliveryDirectory: defaultDeliveryDirectory,
        telemetry: telemetryEmit,
      });
    });
  }
  // A2A transport extras: a channel/mailbox over this same store instance.
  // The envelope from.participantId is a claim recorded beside the connector
  // actor (the callerOf honesty rule); authorization stays the store's.
  // Bound only while SILKA_RUN_A2A is on, with a2a-protocol.mjs imported
  // on first action use (no mailbox/channel exists while off).
  if (features.a2a) {
    runActions.set('silka_a2a_send', async (args) => {
      const { createA2AChannel } = await loadA2AModule();
      return createA2AChannel({
        runs: /** @type {import('./a2a-protocol.mjs').A2ARuns} */ (runs),
        participantId: /** @type {{ participantId: string }} */ (/** @type {{ from: { participantId: string } }} */ (args.envelope).from).participantId,
        actor: connectorId,
        nodeId: syncNodeId ?? null,
      }).send(/** @type {import('./a2a-protocol.mjs').A2AEnvelopeInput} */ (args.envelope));
    });
    runActions.set('silka_a2a_inbox', async (args) => {
      const { A2AMailbox } = await loadA2AModule();
      return new A2AMailbox(runs, {
        runId: args.runId, participantId: args.participantId,
        nodeId: args.nodeId ?? syncNodeId ?? null,
      }).poll({
        ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      });
    });
  }
  // Time-travel tools, bound only while SILKA_RUN_SNAPSHOTS is on. The
  // connector side of run-snapshots.mjs (replay/diff derivations) is
  // imported on first use; the module still loads via persistent-runs'
  // canonical-projection use (documented residual, storage untouched).
  if (features.snapshots) {
    runActions.set('silka_run_replay', async (args) => {
      const { replayRun, replaySummary } = await loadSnapshotsModule();
      return replaySummary(await replayRun(
        { runs, runId: args.runId },
        { uptoEventId: args.atEventId, checkpointCount: args.checkpointCount }));
    });
    runActions.set('silka_run_diff', async (args) => {
      const { diffRunStates } = await loadSnapshotsModule();
      return diffRunStates(
        runs.runSnapshot({ runId: /** @type {string} */ (args.runIdA), ...(args.atEventIdA ? { eventId: args.atEventIdA } : {}) }),
        runs.runSnapshot({ runId: /** @type {string} */ (args.runIdB), ...(args.atEventIdB ? { eventId: args.atEventIdB } : {}) }));
    });
  }
  if (followEnabled) {
    exposed.push(schema('silka_run_followups', 'List follow-up records for the configured project.', {}));
    runActions.set('silka_run_followups', bindRunAction(runs.followups));
    if (openCodeEnabled) {
      exposed.push(schema('silka_run_follow', 'Register an existing OpenCode turn for follow-up.', {
        runId: projectSessionIdProp, sessionId: sessionIdProp, messageId: { type: 'string', pattern: openCodeMessageId.source },
      }));
      runActions.set('silka_run_follow', bindRunAction(runs.follow));
    }
  }
  // Registration is the single feature gate for both discovery and invocation.
  const enabled = runToolsContract().tools.filter(({ name }) => runActions.has(name));
  return { tools: [...enabled, ...exposed], actions: runActions, features,
    // Approvals adapter + shared telemetry emitter for the bridge's safety
    // guard (late-bound there, mirroring assertVariantSendable): the guard
    // consumes one-time approvals from this same store and emits
    // safety.policy_decision into the same sink.
    approvals: {
      requestApproval: runs.requestApproval, decideApproval: runs.decideApproval,
      listApprovals: runs.listApprovals, consumeApproval: runs.consumeApproval,
    },
    telemetryEmit,
    reserveDelegation: followEnabled ? runs.reserveDelegation : undefined,
    reserveSendTurn: followEnabled
      ? (runId, projectSessionId, sessionId, turn) => runs.reserveSendTurn(runId, projectSessionId, sessionId, turn)
      : undefined,
    // Threaded into delegation.send by the bridge (lazy, runs created here):
    // refuses sends to budget-exhausted tracked variants only.
    assertVariantSendable: (followupId) => runs.assertVariantSendable(followupId),
    // Per-run budget guard for delegation dispatch/send (budget-exhausted
    // run-scoped delegations are refused before the hub; in-budget passes).
    assertBudgetSpendable: (followupId) => runs.assertBudgetSpendable(followupId) };
}

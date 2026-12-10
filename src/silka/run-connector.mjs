import fs from 'node:fs';
import path from 'node:path';
import { createOpenCodeObserver, openCodeMessageId } from './opencode-observer.mjs';
import { completionTarget } from './run-followup.mjs';
import { createPersistentRuns } from './persistent-runs.mjs';
import { diffRunStates, replayRun, replaySummary } from './run-snapshots.mjs';
import { silkaConfigDir } from './paths.mjs';
import { createJsonlTelemetrySink, resolveTelemetryEmitter, telemetryFileFromConfig } from './telemetry.mjs';

export function createRunTools({ settings, projects, ensureReady, connectorId, schema, projectSessionIdProp, sessionIdProp }) {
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
  let runs;
  runs = createPersistentRuns({
    // Per-project default budget from the existing connector settings file
    // (settings.defaultBudget, same shape as a per-run budget; validated in
    // the store constructor with field-named errors). Absent = no default.
    ...(settings.defaultBudget !== undefined ? { defaultBudget: settings.defaultBudget } : {}),
    telemetry: telemetrySink,
    directory: path.join(silkaConfigDir(), 'persistent-runs'),
    authorize: projects.requireProject,
    observe: (projectId, sessionId) => projects.delegation(projectId).observeRuntime({ sessionId }),
    observeOpenCode: openCode && ((id, sid, mid) => openCode(projects.requireProject(id).root, sid, mid)),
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
    memoryWorkspaceFor: (id) => projects.requireProject(id).root,
    // Self-edit file targets (routing/recipe) resolve the same project root;
    // prompt overrides need no workspace. No runSelfEvals is injected here:
    // evaluation stays library/supervisor-side (no candidate-aware runner
    // exists in the bridge), so MCP exposes propose/list/apply/rollback.
    selfEditWorkspaceFor: (id) => projects.requireProject(id).root,
  });
  const openCodeEnabled = Boolean(openCode);
  const runActions = new Map();
  const contract = JSON.parse(fs.readFileSync(new URL('./run-tools-v2.json', import.meta.url), 'utf8'));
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
  const exposed = [...contract.tools,
    schema('silka_run_open', 'Open a run in an authorized project.', {
      projectSessionId: projectSessionIdProp,
      priority: { type: 'integer', minimum: -1000, maximum: 1000 },
      wake: wakeProp,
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
    schema('silka_run_observe', openCodeEnabled ? 'Observe a Rack turn or an OpenCode user message.' : 'Record a completion confirmed by Rack.', {
      runId: projectSessionIdProp, projectSessionId: projectSessionIdProp, sessionId: sessionIdProp,
      turn: { type: 'integer', minimum: 1 },
      ...(openCodeEnabled ? { messageId: { type: 'string', pattern: openCodeMessageId.source } } : {}),
    }, openCodeEnabled ? ['runId', 'projectSessionId', 'sessionId'] : undefined)];
  runActions.set('silka_run_open', runs.open);
  runActions.set('silka_run_setup', async (args) => {
    if (!args || Object.keys(args).length !== 1 || !Object.hasOwn(args, 'projectSessionId')) {
      throw Object.assign(new Error('Use projectSessionId.'), { code: 'E_INPUT' });
    }
    projects.requireProject(args.projectSessionId);
    await ensureReady();
    return runs.setup(args);
  });
  runActions.set('silka_run_find_setup', (args) => ({ setup: runs.findSetup(args) }));
  runActions.set('silka_run_inbox', runs.inbox);
  runActions.set('silka_run_send', runs.send);
  runActions.set('silka_run_accept_decision', runs.acceptDecision);
  runActions.set('silka_run_reply_worker', runs.replyWorker);
  runActions.set('silka_run_evidence', runs.evidence);
  runActions.set('silka_run_observe', runs.observe);
  // Variant spawning (§7.6 slice): spawn/list/select/mark are contract tools
  // (run-tools-v2.json) bound here like acceptDecision; every method
  // re-authorizes the project and re-checks budget server-side.
  runActions.set('silka_run_spawn_variants', runs.spawnVariants);
  runActions.set('silka_run_variants', runs.listVariants);
  runActions.set('silka_run_select_variant', runs.selectVariant);
  runActions.set('silka_run_mark_variant_exhausted', runs.markVariantExhausted);
  // Run memory (SHARED-MEMORY slice): contract tools bound like variants.
  // There is no pre-existing bridge memory tool that creates index rows
  // (Code Mode memory.add writes the workspace store directly and would
  // only ever surface here as dangling facts-without-index), so write,
  // search, summarize and state ship together; get/supersede stay
  // library-only.
  runActions.set('silka_run_memory_write', runs.writeMemory);
  runActions.set('silka_run_memory_search', runs.searchMemory);
  runActions.set('silka_run_summarize_run', runs.summarizeRun);
  runActions.set('silka_run_memory_state', runs.memoryState);
  // Multi-mission scheduler (mission-scheduler.mjs): contract tools bound
  // like variants/memory; every method re-authorizes and re-validates
  // server-side (priority/wake rules live in mission-scheduler-config.mjs).
  runActions.set('silka_run_list_scheduler_runs', runs.listSchedulerRuns);
  runActions.set('silka_run_update_scheduler_state', runs.updateSchedulerState);
  runActions.set('silka_run_set_scheduler_config', runs.setSchedulerConfig);
  // Per-run budgets + exact-hash cache (contract tools in run-tools-v2.json):
  // bound like scheduler config; every method re-authorizes and revalidates
  // server-side (budget rules live in budget.mjs).
  runActions.set('silka_run_halt_state', runs.haltState);
  runActions.set('silka_run_set_halted', runs.setHalted);
  runActions.set('silka_run_budget_state', runs.budgetState);
  runActions.set('silka_run_set_budget', runs.setBudget);
  runActions.set('silka_run_mark_budget_paused', runs.markBudgetPaused);
  runActions.set('silka_run_semantic_cache_lookup', runs.lookupSemanticCache);
  runActions.set('silka_run_semantic_cache_store', runs.storeSemanticCache);
  // Multiplayer (contract tools in run-tools-v2.json): presence/grants/
  // takeover. Participant identity resolution lives in persistent-runs
  // (callerOf): the connector actor is the authorization identity, a
  // participantId arg is a claimed display identity recorded beside it.
  // The delegation bridge defaults heartbeat meta.clientName from the MCP
  // client name when omitted (see delegation-bridge.mjs).
  // Self-improving (§7.5 contract tools): propose/list/apply/rollback bound
  // like acceptDecision. Evaluate is intentionally library-only (injected
  // runner); list maps to summaries so patch values stay out of the MCP
  // surface. Every method re-authorizes and re-checks roles server-side.
  runActions.set('silka_run_self_edit_propose', runs.proposeSelfEdit);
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
  runActions.set('silka_run_self_edit_apply', runs.applySelfEdit);
  runActions.set('silka_run_self_edit_rollback', runs.rollbackSelfEdit);
  runActions.set('silka_run_heartbeat_presence', runs.heartbeatPresence);
  runActions.set('silka_run_list_presence', runs.listPresence);
  runActions.set('silka_run_grant', runs.grantRun);
  runActions.set('silka_run_revoke_grant', runs.revokeGrant);
  runActions.set('silka_run_list_grants', runs.listGrants);
  runActions.set('silka_run_takeover', runs.takeoverRun);
  // Time travel (§7.4, contract tools): snapshot/fork bind straight to the
  // store methods; replay/diff snapshot server-side and derive here, so
  // event texts never round-trip merely to be re-derived. Replay drops the
  // event records (ids/hashes only); diff is ids/hashes by construction.
  // Sandbox-safety approvals (§7.10 contract tools): request/decide/list
  // bound straight to the store; decide enforces coordinator+ server-side.
  // Policy evaluation itself stays internal (agents receive typed
  // deny/approve-required errors from delegation dispatch, never a tool).
  runActions.set('silka_run_request_approval', runs.requestApproval);
  runActions.set('silka_run_decide_approval', runs.decideApproval);
  runActions.set('silka_run_list_approvals', runs.listApprovals);
  runActions.set('silka_run_snapshot', runs.runSnapshot);
  runActions.set('silka_run_fork', runs.forkRun);
  runActions.set('silka_run_replay', async (args) => replaySummary(await replayRun(
    { runs, runId: args.runId },
    { uptoEventId: args.atEventId, checkpointCount: args.checkpointCount })));
  runActions.set('silka_run_diff', (args) => diffRunStates(
    runs.runSnapshot({ runId: args.runIdA, ...(args.atEventIdA ? { eventId: args.atEventIdA } : {}) }),
    runs.runSnapshot({ runId: args.runIdB, ...(args.atEventIdB ? { eventId: args.atEventIdB } : {}) })));
  if (followEnabled) {
    exposed.push(schema('silka_run_followups', 'List follow-up records for the configured project.', {}));
    runActions.set('silka_run_followups', runs.followups);
    if (openCodeEnabled) {
      exposed.push(schema('silka_run_follow', 'Register an existing OpenCode turn for follow-up.', {
        runId: projectSessionIdProp, sessionId: sessionIdProp, messageId: { type: 'string', pattern: openCodeMessageId.source },
      }));
      runActions.set('silka_run_follow', runs.follow);
    }
  }
  return { tools: exposed, actions: runActions,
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

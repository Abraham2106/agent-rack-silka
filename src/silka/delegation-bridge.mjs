import fs from 'node:fs';
import { conversationTool, launchTool } from './rack-launch-receipts.mjs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { validateWorkspacePath } from 'agent-rack/dist/security/workspace.js';
import { createDelegation } from './delegation.mjs';
import { createProjectSessions, prepareProjectWorktree, projectArtifactIdentity, projectChanges, projectWorktreeExists } from './project-sessions.mjs';
import { createHubLink, isNotSentError } from './hub-link.mjs';
import { ensureHub, openHubClient, loadSilkaConfig, repoRoot, effectiveAgentRackConfig } from './hub.mjs';
import { findInPath } from './agents/detect.mjs';
import { loadRouting, resolveRouting } from './routing.mjs';
import { pathsEqual, silkaConfigDir } from './paths.mjs';
import { stampPrompt } from './mark.mjs';
import { redactSecrets } from './redact.mjs';
import { readTrustedVerification } from './evidence.mjs';
import { createSafetyAssertion, supportsSandboxedCodex } from './safety-policy.mjs';
// Re-exported: callers and tests import it from here.
export { supportsSandboxedCodex };
import { silkaSecretDenylist } from './tasks/denylist.mjs';

/**
 * @typedef {Record<string, unknown>} SchemaProp
 * @typedef {{ type: string, properties: Record<string, SchemaProp>, required: string[], additionalProperties: boolean, anyOf?: Array<{ required: string[] }> }} ToolInputSchema
 * @typedef {{ name: string, description: string, inputSchema: ToolInputSchema }} ToolDefinition
 * @typedef {Error & { code: string }} BridgeError
 * @typedef {(args: Record<string, unknown>, operation?: string, signal?: AbortSignal) => Promise<unknown> | unknown} ActionFn
 * @typedef {import('./delegation.mjs').DelegationApi} DelegationApi
 * @typedef {import('./delegation.mjs').DelegationDeps} DelegationDeps
 * @typedef {import('./delegation.mjs').DelegationEntry} DelegationEntry
 * @typedef {import('./delegation.mjs').HubInfo} HubInfo
 * @typedef {import('./delegation.mjs').LaunchResult} LaunchResult
 * @typedef {import('./delegation.mjs').BeforeLaunchFn} BeforeLaunchFn
 * @typedef {import('./delegation.mjs').BeforeSendFn} BeforeSendFn
 * @typedef {import('./delegation.mjs').SafetyDescriptor} SafetyDescriptor
 * @typedef {import('./safety-policy.mjs').SafetyAction} SafetyAction
 * @typedef {import('./safety-policy.mjs').SafetyProfile} SafetyProfile
 * @typedef {import('./safety-policy.mjs').SafetyEmit} SafetyEmit
 * @typedef {import('./safety-policy.mjs').ConsumeApprovalFn} ConsumeApprovalFn
 * @typedef {{ callTool: (name: string, args: Record<string, unknown>) => Promise<unknown>, connect: () => Promise<void>, close: () => Promise<void> }} HubLink
 * @typedef {{ id: string, name: string, root: string, origin: string, baseCommit: string, openedAt: string, sourceSessionId?: string, [key: string]: unknown }} ProjectRecord
 * @typedef {{ projectSessionId: string, name: string, workspace: string | undefined, origin: string, baseCommit: string, openedAt: string }} ProjectView
 * @typedef {{ delegateProject: (args: { workspace?: string, [key: string]: unknown }, beforeLaunch?: BeforeLaunchFn, signal?: AbortSignal) => Promise<LaunchResult>, sendProject: (args: { sessionId: string, text: string, [key: string]: unknown }, beforeSend?: BeforeSendFn) => Promise<{ sessionId: string, accepted: boolean }> }} ProjectDelegationExtras
 * @typedef {DelegationApi & ProjectDelegationExtras} ProjectDelegationGroup
 * @typedef {{ advanceBase: (id:string,expected:unknown,next:unknown,reason:unknown)=>unknown, requireProject: (id: string) => ProjectRecord, open: (raw: Record<string, unknown>, clientName?: string) => Promise<ProjectView>, find: (raw?: Record<string, unknown>) => { matches: ProjectView[], total: number, ambiguous: boolean }, describe: (id: string) => ProjectView, delegation: (id: string) => ProjectDelegationGroup }} ProjectSessions
 * @typedef {{ requestApproval: (args: import('./persistent-runs.mjs').RequestApprovalArgs) => unknown, decideApproval: (args: import('./persistent-runs.mjs').DecideApprovalArgs) => unknown, listApprovals: (args: import('./persistent-runs.mjs').ListApprovalsArgs) => unknown, consumeApproval: (args: { projectSessionId: unknown, runId: unknown, followupId: unknown, actionKind: string | undefined, targetKey: unknown, participantId: unknown }) => Promise<{ approvalId?: unknown } | null | undefined> | import('./persistent-runs.mjs').ConsumeApprovalResult }} ApprovalsAdapter
 * @typedef {(runId: string, projectSessionId: string, idempotencyKey: string) => { followupId: string }} ReserveDelegationFn
 * @typedef {(runId: string, projectSessionId: string, sessionId: string, turn: number) => { followupId: string } | Promise<{ followupId: string }>} ReserveSendTurnFn
 * @typedef {{ sync: boolean, autosync: boolean, a2a: boolean, memory: boolean, selfEdit: boolean, snapshots: boolean, scheduler: boolean, variants: boolean, budgets: boolean }} RunFeatures
 * @typedef {{ tools: ToolDefinition[], actions: Map<string, ActionFn>, features: RunFeatures, approvals: ApprovalsAdapter | null, telemetryEmit: SafetyEmit | undefined, reserveDelegation?: ReserveDelegationFn, reserveSendTurn?: ReserveSendTurnFn, assertVariantSendable?: (followupId: string | undefined) => unknown, assertBudgetSpendable?: (followupId: string) => unknown, openCodeWorker?: boolean }} RunTools
 */

/**
 * @param {string} name @param {string} description @param {Record<string, SchemaProp>} properties
 * @param {string[]} [required] @returns {ToolDefinition}
 */
const schema = (name, description, properties, required = Object.keys(properties)) => ({ name, description, inputSchema: {
  type: 'object', properties, required, additionalProperties: false,
} });
/** @type {SchemaProp} */
const string = { type: 'string' };
// Patterns/lengths mirror the server-side validation (fail-closed there;
// e.g. review+workspace-write stays a server rule, not an allOf/if-then).
const workspaceProp = { type: 'string', pattern: '^[a-z][a-z0-9-]{0,63}$' };
const sessionIdProp = { type: 'string', pattern: '^[A-Za-z0-9_-]{8,128}$' };
const projectSessionIdProp = { type: 'string', pattern: '^[0-9a-f-]{36}$' };
const idempotencyKeyProp = { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,128}$' };
/** @type {(minLength: number, maxLength: number) => SchemaProp} */
const bounded = (minLength, maxLength) => ({ type: 'string', minLength, maxLength });
/** @type {[ToolDefinition, ToolDefinition, ToolDefinition]} */
const tools = [
  schema('silka_delegate', 'Start a role-based task in a registered workspace and return a durable session ID.', {
    workspace: workspaceProp, role: { enum: ['plan', 'implement', 'review'] }, task: bounded(1, 12_000),
    access: { enum: ['read-only', 'workspace-write'] }, acceptance: bounded(1, 3_000), idempotencyKey: idempotencyKeyProp,
    attempt: { type: 'integer', minimum: 0 },
  }),
  schema('silka_delegation_status', 'Get the status and brief outcome of a session you own, without its transcript.', { sessionId: sessionIdProp }),
  schema('silka_delegation_send', 'Send a follow-up to a session you own after its current turn.', { sessionId: sessionIdProp, text: bounded(1, 12_000) }),
];

/** @type {ToolDefinition[]} */
const projectTools = [
  schema('silka_project_open', 'Open or recover a project session pinned to the current HEAD.', {
    workspace: workspaceProp, name: bounded(1, 80), sourceSessionId: string,
  }, ['workspace', 'name']),
  schema('silka_project_find', 'Find shared sessions by name across authorized projects.', { name: bounded(1, 80), origin: string }, []),
  schema('silka_project_status', 'Get task IDs and statuses for a shared session.', { projectSessionId: projectSessionIdProp }),
];


/** @param {string} code @param {string} message @returns {BridgeError} */
function error(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * Definitive not-sent for a create: only a connection refusal proves the
 * hub never received it. Every other transport failure on create stays
 * ambiguous (E_HUB → E_LAUNCH_UNKNOWN, never a duplicate launch).
 */
/** @param {string} name @param {unknown} err @returns {boolean} */
export function isDefinitiveNotSentCreateError(name, err) {
  if (name !== 'agent_session_create' || !isNotSentError(err)) return false;
  const errRecord = /** @type {{ code?: unknown, message?: unknown, cause?: { code?: unknown, message?: unknown } | null | undefined } | null | undefined} */ (err);
  const texts = [errRecord?.code, errRecord?.message, errRecord?.cause?.code, errRecord?.cause?.message].filter(Boolean).join(' ');
  return /ECONNREFUSED|connection refused/i.test(texts);
}

/**
 * Rack confirms a turn in plain text and only Silka's own denials are JSON.
 * Reading a confirmation as a failure makes the caller pay for the turn twice.
 * @param {unknown} raw @returns {HubInfo}
 */
export function acceptedTurn(raw) {
  let result = raw;
  if (typeof raw === 'string') {
    try { result = JSON.parse(raw); } catch { return {}; }
  }
  const info = /** @type {(HubInfo & { code?: string }) | null | undefined} */ (result);
  if (info?.code) throw error(info.code, 'Hub denied this turn.');
  return info ?? {};
}

/**
 * Stamps prompts as the connected MCP client (fallback 'dot'); stampPrompt sanitizes the label.
 * @param {import('@modelcontextprotocol/sdk/server/index.js').Server} server @param {string} prompt
 * @param {number} depth @returns {string}
 */
export function stampForServer(server, prompt, depth) {
  let clientName;
  try { clientName = server?.getClientVersion?.()?.name; } catch { clientName = undefined; }
  const from = typeof clientName === 'string' && clientName.trim() ? clientName : 'dot';
  return stampPrompt(prompt, depth, from);
}


/**
 * @param {import('@modelcontextprotocol/sdk/server/index.js').Server} server @param {DelegationApi} delegation
 * @param {ProjectSessions | null | undefined} projects @param {RunTools | null | undefined} runTools
 * @returns {void}
 */
export function registerDelegationTools(server, delegation, projects, runTools) {
  /** @type {Map<string, ActionFn>} */
  const actions = new Map([
    [tools[0].name, (args, _operation, signal) => delegation.delegate(args, undefined, signal)], [tools[1].name, /** @type {ActionFn} */ (delegation.status)], [tools[2].name, /** @type {ActionFn} */ (delegation.send)],
  ]);
  /** @type {ToolDefinition[]} */
  const exposed = projects ? [...tools.map((tool, index) => {
    /** @type {Record<string, SchemaProp>} */
    const properties = { ...tool.inputSchema.properties, projectSessionId: projectSessionIdProp };
    if (index === 0) {
      if (runTools?.reserveDelegation) {
        properties.runId = projectSessionIdProp;
        if (runTools.openCodeWorker) properties.harness = { enum: ['opencode'] };
      }
      return { ...tool, inputSchema: { ...tool.inputSchema, properties,
        required: tool.inputSchema.required.filter((key) => key !== 'workspace'),
        anyOf: [{ required: ['workspace'] }, { required: ['projectSessionId'] }],
      } };
    }
    // Run-scoped sends mirror run-scoped delegates: runId is an optional
    // property (existing callers are unchanged); when supplied and project
    // follow-up is enabled, the send reserves its exact turn server-side.
    if (index === 2 && runTools?.reserveSendTurn) properties.runId = projectSessionIdProp;
    return { ...tool, inputSchema: { ...tool.inputSchema, properties } };
  }), ...projectTools] : tools;
  if (projects) {
    actions.set('silka_project_open', (args) => projects.open(args, server.getClientVersion()?.name));
    actions.set('silka_project_find', projects.find);
    actions.set('silka_project_status', async (args) => {
      if (!args || Object.keys(args).some((key) => key !== 'projectSessionId')) throw error('E_INPUT', 'Use projectSessionId.');
      return { ...projects.describe(/** @type {string} */ (args.projectSessionId)), ...await projects.delegation(/** @type {string} */ (args.projectSessionId)).listTasks() };
    });
    for (const [index, method] of /** @type {Array<'delegate' | 'status' | 'send'>} */ (['delegate', 'status', 'send']).entries()) {
      const tool = /** @type {ToolDefinition} */ (tools[index]);
      const original = /** @type {ActionFn} */ (actions.get(tool.name));
      actions.set(tool.name, (args, operation, signal) => {
        if (method === 'delegate' && args && Object.hasOwn(args, 'runId')) {
          if (!runTools?.reserveDelegation || !Object.hasOwn(args, 'projectSessionId')) throw error('E_INPUT', 'The run requires a project and enabled follow-up.');
          const { runId, projectSessionId, ...rest } = args;
          const group = projects.delegation(/** @type {string} */ (projectSessionId));
          const reserveDelegation = runTools.reserveDelegation;
          return group.delegateProject(/** @type {{ workspace?: string, [key: string]: unknown }} */ (rest), () => reserveDelegation(/** @type {string} */ (runId), /** @type {string} */ (projectSessionId), /** @type {string} */ (rest.idempotencyKey)), signal);
        }
        if (method === 'send' && args && Object.hasOwn(args, 'runId')) {
          if (!runTools?.reserveSendTurn || !Object.hasOwn(args, 'projectSessionId')) {
            throw error('E_INPUT', 'The run requires a project and enabled follow-up.');
          }
          const { runId, projectSessionId, ...rest } = args;
          const group = projects.delegation(/** @type {string} */ (projectSessionId));
          // Fail closed: a run-scoped send whose reservation cannot be
          // established never reaches dispatch (see delegation.send).
          const reserveSendTurn = runTools.reserveSendTurn;
          /** @type {BeforeSendFn} */
          const beforeSend = (nextTurn, sessionId) =>
            reserveSendTurn(/** @type {string} */ (runId), /** @type {string} */ (projectSessionId), sessionId, nextTurn);
          return typeof group.sendProject === 'function'
            ? group.sendProject(/** @type {{ sessionId: string, text: string, [key: string]: unknown }} */ (rest), beforeSend)
            : group.send(/** @type {{ sessionId: string, text: string }} */ (rest), undefined, beforeSend);
        }
        if (method === 'delegate' && args && Object.hasOwn(args, 'harness')) {
          throw error('E_INPUT', 'Explicit OpenCode requires projectSessionId and runId.');
        }
        if (!args || !Object.hasOwn(args, 'projectSessionId')) return original(args, operation, signal);
        const { projectSessionId, ...rest } = args;
        const group = projects.delegation(/** @type {string} */ (projectSessionId));
        return method === 'delegate' ? group.delegateProject(/** @type {{ workspace?: string, [key: string]: unknown }} */ (rest), undefined, signal) : group[method](/** @type {{ sessionId: string, text: string, [key: string]: unknown }} */ (rest));
      });
    }
  }
  const runActions = runTools?.actions;
  if (runTools) {
    exposed.push(...runTools.tools);
    for (const [name, fn] of /** @type {Map<string, ActionFn>} */ (runActions)) actions.set(name, fn);
    // Multiplayer presence: when the caller's meta omits clientName, default
    // the claimed display name from the MCP client identity this bridge
    // already sees (the stampForServer pattern above). This is provenance
    // only — authorization still uses the connector actor in the run store,
    // and an explicit clientName in args always wins.
    const heartbeat = /** @type {Map<string, ActionFn>} */ (runActions).get('silka_run_heartbeat_presence');
    if (heartbeat) {
      actions.set('silka_run_heartbeat_presence', (args, operation, signal) => {
        let clientName;
        try { clientName = server.getClientVersion?.()?.name; } catch { clientName = undefined; }
        const clean = typeof clientName === 'string'
          ? clientName.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 128) : '';
        if (!clean || !args || typeof args !== 'object' || Array.isArray(args)) return heartbeat(args, operation, signal);
        /** @type {Record<string, unknown>} */
        const meta = args.meta && typeof args.meta === 'object' && !Array.isArray(args.meta)
          ? { ...args.meta } : {};
        if (meta.clientName === undefined) meta.clientName = clean;
        return heartbeat({ ...args, meta }, operation, signal);
      });
    }
  }
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: exposed }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    let result;
    let isError = false;
    try {
      const fn = actions.get(params.name);
      if (!fn) throw error('E_POLICY', 'This tool is not enabled in the connector.');
      result = await fn(/** @type {Record<string, unknown>} */ (params.arguments), runActions?.has(params.name) ? /** @type {string | undefined} */ (params._meta?.['silka/operation-id']) : undefined, signal);
    } catch (err) {
      isError = true;
      const errObj = /** @type {{ code?: unknown, message?: unknown } | null | undefined} */ (err);
      const code = typeof errObj?.code === 'string' && /^E_[A-Z_]+$/.test(errObj.code) ? errObj.code : 'E_RUNTIME';
      // Choke point: nothing reaches the MCP client unscrubbed, whatever
      // surface (hub message, git stderr) produced the error text.
      result = { code, message: code === 'E_RUNTIME' ? 'Internal connector error.' : redactSecrets(/** @type {string} */ (errObj?.message ?? '')) };
    }
    if (!isError && runActions?.has(params.name)) return { content: [], structuredContent: /** @type {Record<string, unknown>} */ (result) };
    return { content: [{ type: 'text', text: JSON.stringify(result) }], ...(isError ? { isError } : {}) };
  });
}

// The local operator owns the isolation of this launcher. Do not trust a
// repository setting, a selectable CLI path, or OpenCode's plan mode as a sandbox.
/**
 * @param {{ transport?: unknown, command?: unknown, args?: unknown, [key: string]: unknown } | null | undefined} agent
 * @param {{ launcher?: string, sha256?: string, [key: string]: unknown } | null | undefined} profile
 * @returns {boolean}
 */
export function matchesOpenCodeLauncher(agent, profile) {
  if (!profile || typeof profile.launcher !== 'string' || !path.isAbsolute(profile.launcher)
    || !/^[a-f0-9]{64}$/.test(profile.sha256 ?? '') || agent?.transport !== 'claude_stream_json'
    || agent.command !== process.execPath || !Array.isArray(agent.args) || agent.args.length !== 1
    || agent.args[0] !== profile.launcher) return false;
  try {
    const file = fs.lstatSync(profile.launcher);
    return file.isFile() && !file.isSymbolicLink()
      && createHash('sha256').update(fs.readFileSync(profile.launcher)).digest('hex') === profile.sha256;
  } catch {
    return false;
  }
}

/** @param {string} configFile @returns {Promise<void>} */
export async function startDelegationBridge(configFile) {
  if (!configFile || process.env.SILKA_TASK_ID || Number(process.env.SILKA_DEPTH ?? 0) > 0 || process.env.SILKA_AGENT) {
    throw error('E_POLICY', 'The connector requires explicit local configuration and cannot run inside a subagent.');
  }
  const connectorFile = fs.realpathSync(configFile);
  const settings = JSON.parse(fs.readFileSync(connectorFile, 'utf8'));
  const workspaces = settings?.workspaces;
  if (!workspaces || typeof workspaces !== 'object' || Array.isArray(workspaces)
      || !Object.keys(workspaces).length || Object.entries(workspaces).some(([name, root]) => (
        !/^[a-z][a-z0-9-]{0,63}$/.test(name) || typeof root !== 'string' || !path.isAbsolute(root)
      ))) {
    throw error('E_INPUT', 'The local file requires {workspaces: {alias: absolutePath}}.');
  }
  const hubConfig = loadSilkaConfig();
  const policy = hubConfig.config.security?.executionPolicy ?? 'workspace-write';
  if (!['read-only', 'workspace-write'].includes(policy) || hubConfig.config.security?.requireSseAuth === false
    || hubConfig.config.security?.sanitizeEnv === false) {
    throw error('E_POLICY', 'The connector requires an authenticated hub, a sanitized environment and no unrestricted access.');
  }
  /** @type {(alias: string) => string} */
  const resolveWorkspace = (alias) => {
    if (!Object.hasOwn(workspaces, alias)) throw error('E_SCOPE', 'Workspace is not registered for this connector.');
    try {
      const root = fs.realpathSync(workspaces[alias]);
      if (!fs.statSync(root).isDirectory()) throw new Error();
      return validateWorkspacePath(root, hubConfig.config.allowedWorkspaces ?? []).canonicalPath;
    } catch {
      throw error('E_SCOPE', 'The canonical workspace path is no longer allowed.');
    }
  };
  const sources = new Set(Object.keys(workspaces).map(resolveWorkspace));
  const shim = path.join(repoRoot(), 'shims', 'agent-shim.mjs');
  const openCodeWorker = () => {
    const profile = settings.openCodeWorker;
    if (!matchesOpenCodeLauncher(hubConfig.config.agents?.opencode, profile)) return false;
    const launcher = fs.realpathSync(profile.launcher);
    return [...sources].every((root) => {
      const relative = path.relative(root, launcher);
      return relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative);
    });
  };
  /** @type {(workspace: string, role: string, access: string, harness?: string, attempt?: number) => { agent: string, model?: string }} */
  const selectAgent = (workspace, role, access, harness, attempt = 0) => {
    if (![...sources].some((source) => pathsEqual(source, workspace)) || (access === 'workspace-write' && policy === 'read-only')) {
      throw error('E_POLICY', 'The connector does not authorize that access.');
    }
    if (harness === 'opencode') {
      if (access !== 'read-only' || !openCodeWorker()) {
        throw error('E_POLICY', 'OpenCode requires a trusted read-only launcher in the local connector and hub.');
      }
      return { agent: 'opencode' };
    }
    const routed = /** @type {{ agent: string | undefined, model: string | undefined }} */ (resolveRouting({ role }, /** @type {{ routing: ReturnType<typeof loadRouting>, attempt: number }} */ ({ routing: loadRouting(workspace), attempt })));
    const agents = hubConfig.config.agents ?? {};
    const installed = (process.env.CODEX_BIN && fs.existsSync(process.env.CODEX_BIN))
      || ['codex', 'codex.exe', 'codex.cmd'].some((name) => findInPath(name));
    /** @type {(agent: string | undefined) => boolean} */
    const compatible = (agent) => Object.hasOwn(agents, /** @type {string} */ (agent)) && supportsSandboxedCodex(agents[/** @type {string} */ (agent)], shim)
      && installed;
    const agent = [routed.agent, 'codex'].find(compatible);
    if (!agent) throw error('E_POLICY', 'No available agent can enforce this sandbox.');
    return { agent, model: agent === routed.agent ? routed.model : undefined };
  };
  // Never make a new public listener. This connects to the same authenticated loopback hub.
  const hub = /** @type {HubLink} */ (createHubLink(async () => {
    const live = await ensureHub();
    const activeConfig = path.join(silkaConfigDir(), 'agent-rack.effective-' + live.port + '.json');
    if (live.port !== hubConfig.port || !isDeepStrictEqual(live.config, hubConfig.config)
      || !isDeepStrictEqual(JSON.parse(fs.readFileSync(activeConfig, 'utf8')), effectiveAgentRackConfig(hubConfig.config))) {
      throw error('E_POLICY', 'The hub configuration differs from the reviewed configuration. Restart the hub before delegating.');
    }
    return openHubClient();
  }));

  const connectorId = createHash('sha256').update(connectorFile).digest('hex');
  const server = new Server({ name: 'silka-delegation', version: '0.1.0' }, { capabilities: { tools: {} } });
  // Variant budget guard, bound after run tools are created below (the runs
  // store exists only with persistentRuns); until then every send passes.
  /** @type {(followupId: string | undefined) => unknown} */
  let variantSendGuard = () => true;
  // Per-run budget guard, same late-bound pattern: bound to the run store's
  // assertBudgetSpendable once run tools exist; until then every spend passes.
  /** @type {(followupId: string) => unknown} */
  let budgetSpendGuard = () => true;
  // Sandbox-safety guard (§7.10): same late-bound pattern. The profile is
  // built from the reviewed hub config (per-agent template + shipped shim),
  // the SEC-17 denylist, the verified-plan-launcher check, and the local
  // connector's explicit risk acceptance
  // (settings.safety.acceptUnsandboxedAgentWorkspaceWriteRisk === true).
  // Approval consumption binds after run tools exist; without a store (or
  // without a project on the direct path) approve-required fails closed —
  // selectAgent above already rejects ineligible Codex templates and
  // non-read-only OpenCode launches, so the guard is defense in depth plus
  // the audit/telemetry record, never a loosening.
  const secretDenylist = silkaSecretDenylist();
  /** @type {(descriptor: SafetyAction) => SafetyProfile} */
  const safetyProfileFor = (descriptor) => ({
    template: hubConfig.config.agents?.[/** @type {string} */ (descriptor.agent)] ?? undefined,
    shim,
    secretDenylist,
    planLauncherVerified: descriptor.agent === 'opencode' ? openCodeWorker() : undefined,
    acceptUnsandboxedAgentWorkspaceWriteRisk: settings.safety?.acceptUnsandboxedAgentWorkspaceWriteRisk === true,
  });
  /** @type {ApprovalsAdapter | null} */
  let approvalsAdapter = null;
  /** @type {SafetyEmit | undefined} */
  let safetyEmit;
  /** @type {(projectSessionId: string | null) => (descriptor?: SafetyAction) => Promise<import('./safety-policy.mjs').SafetyDecision>} */
  const safetyAssertionForProject = (projectSessionId) => createSafetyAssertion({
    projectSessionId: projectSessionId ?? undefined,
    profileFn: safetyProfileFor,
    consumeApproval: /** @type {ConsumeApprovalFn | undefined} */ (projectSessionId && approvalsAdapter
      ? (args) => /** @type {ApprovalsAdapter} */ (approvalsAdapter).consumeApproval(args) : null),
    emit: safetyEmit,
  });
  /** @type {DelegationDeps} */
  const dependencies = {
    assertVariantSendable: (followupId) => variantSendGuard(followupId),
    assertBudgetSpendable: (followupId) => budgetSpendGuard(followupId),
    assertSafetyAllowed: (descriptor) => safetyAssertionForProject(null)(descriptor),
    file: path.join(silkaConfigDir(), 'delegation', connectorId + '.json'),
    // Cross-client launch registry for the direct path only: two connectors
    // must not launch the same idempotency key twice. The project route
    // overrides this with null (its per-project ledger is already shared).
    sharedFile: path.join(silkaConfigDir(), 'delegation', 'shared.json'),
    resolveWorkspace, selectAgent, ensureLaunchReady: () => hub.connect(),
    validateResume: (entry) => {
      if (entry.agent === 'opencode' && !openCodeWorker()) {
        throw error('E_POLICY', 'The approved OpenCode launcher is no longer available.');
      }
    },
    stamp: (prompt) => stampForServer(server, prompt, Math.max(1, Number(process.env.SILKA_MAX_DEPTH) || 1)),
    async callHub(name, args) {
      if (name === 'agent_session_create' && args.agent === 'opencode' && !openCodeWorker()) {
        throw error('E_NOT_SENT', 'The OpenCode launcher changed before launch.');
      }
      try {
        const result = await hub.callTool(name, args);
        return /** @type {HubInfo} */ (typeof result === 'string' && name !== 'agent_session_send' ? JSON.parse(result) : result);
      } catch (e) {
        const errObj = /** @type {{ code?: unknown, message?: unknown } | null | undefined} */ (e);
        if (name === 'agent_session_status' && /Session '[A-Za-z0-9_-]+' not found/i.test(/** @type {string} */ (errObj?.message))) {
          throw error('E_EXPIRED', 'The session is no longer in the hub.');
        }
        if (errObj?.code === 'E_POLICY') {
          throw error('E_POLICY', redactSecrets(/** @type {string} */ (errObj?.message) || 'The local hub did not confirm the operation.'));
        }
        if (isDefinitiveNotSentCreateError(name, e)) {
          // The request never reached the hub: definitively not sent, so the
          // caller may retry without duplicating. Static message on purpose
          // (no hub verbatim leaks into the delegation surface).
          throw error('E_NOT_SENT', 'The local hub did not confirm delivery; no task was sent and the request can be retried.');
        }
        throw error('E_HUB', 'The local hub did not confirm the operation.');
      }
    },
  };
  const delegation = createDelegation(dependencies);

  const roots = () => Object.keys(workspaces).flatMap((alias) => {
    try { return [{ alias, root: resolveWorkspace(alias) }]; } catch { return []; }
  });
  const projectDirectory = path.join(silkaConfigDir(), 'delegation', 'shared');
  const projects = /** @type {ProjectSessions} */ (createProjectSessions({ directory: projectDirectory, roots, resolveWorkspace, ensureReady: () => hub.connect() }));
  /** @type {Map<string, ProjectDelegationGroup>} */
  const byProject = new Map();
  projects.delegation = (id) => {
    const project = projects.requireProject(id);
    if (byProject.has(id)) return /** @type {ProjectDelegationGroup} */ (byProject.get(id));
    const api = createDelegation({
      ...dependencies,
      // Per-project safety guard: consumption is bound to this project, so
      // an approval issued for another project can never authorize here.
      assertSafetyAllowed: (descriptor) => safetyAssertionForProject(project.id)(descriptor),
      sharedFile: null,
      async callHub(name, args) {
        if (!settings.ensembleCredential || name !== 'agent_session_send') return dependencies.callHub(name, args);
        return acceptedTurn(await hub.callTool('silka_internal_send', { ...args, project: project.id,
          operation: randomUUID(), credential: settings.ensembleCredential }));
      },
      ...(settings.ensembleCredential || process.env.SILKA_DURABLE_LAUNCH === '1' ? { async durableLaunch(operation, payload) {
        if (payload.agent === 'opencode' && !openCodeWorker()) throw error('E_NOT_SENT', 'The OpenCode launcher changed before launch.');
        const raw = await hub.callTool(launchTool, { ...payload, project: project.id, operation, credential: settings.ensembleCredential });
        const info = /** @type {HubInfo & { code?: string }} */ (typeof raw === 'string' ? JSON.parse(raw) : raw);
        if (info?.code) throw error(info.code, info.code === 'E_CONFLICT'
          ? 'This launch matches a different request. No worker was started.' : 'Silka could not verify the launch. Check the project before retrying.');
        return info;
      },
      async conversation(sessionId) {
        const raw = await hub.callTool(conversationTool, { sessionId, project: project.id, credential: settings.ensembleCredential });
        return /** @type {HubInfo} */ (typeof raw === 'string' ? JSON.parse(raw) : raw);
      } } : {}),
      file: path.join(projectDirectory, project.id + '.json'),
      resolveWorkspace: () => projects.requireProject(id).root,
      prepareTask: (key) => prepareProjectWorktree(projects.requireProject(id), key),
      taskChanges: (entry) => projectChanges(project, entry),
      readVerification: (sessionId) => readTrustedVerification(path.join(projectDirectory, project.id, 'verification'), sessionId),
      artifactIdentity: (entry) => projectArtifactIdentity(project, entry),
      validateTask: (entry) => projectWorktreeExists(project, entry),
    });
    /** @type {ProjectDelegationGroup} */
    const group = {
      ...api,
      delegateProject(args, beforeLaunch, signal) {
        if (Object.hasOwn(args, 'workspace') && !pathsEqual(resolveWorkspace(/** @type {string} */ (args.workspace)), project.root)) {
          throw error('E_SCOPE', 'The workspace does not match this session.');
        }
        return api.delegate({ ...args, workspace: 'shared-project' }, beforeLaunch, signal);
      },
      sendProject(args, beforeSend) {
        return api.send(args, undefined, beforeSend);
      },
    };
    byProject.set(id, group);
    return group;
  };

  /** @type {RunTools | undefined} */
  let runTools;
  if (settings.persistentRuns === true) {
    const { createRunTools } = await import('./run-connector.mjs');
    runTools = /** @type {RunTools} */ (createRunTools({ settings, projects,
      async ensembleBudget(project) {
        const raw = await hub.callTool('silka_internal_budget', { project, credential: settings.ensembleCredential });
        return typeof raw === 'string' ? JSON.parse(raw) : raw;
      },
      async ensembleStop(project, target) {
        const raw = await hub.callTool('silka_internal_cancel', { ...target, project, credential: settings.ensembleCredential });
        const result = /** @type {{ code?: string }} */ (typeof raw === 'string' ? JSON.parse(raw) : raw);
        if (result.code) throw error(result.code, 'The hub did not stop anything.');
        return result;
      },
      async ensembleResume(project) {
        const raw = await hub.callTool('silka_internal_resume', { project, credential: settings.ensembleCredential });
        const result = /** @type {{ code?: string }} */ (typeof raw === 'string' ? JSON.parse(raw) : raw);
        if (result.code) throw error(result.code, 'The hub did not resume anything.');
        return result;
      }, ensureReady: () => hub.connect(),
      connectorId, schema, projectSessionIdProp, sessionIdProp }));
  }
  if (runTools) {
    runTools.openCodeWorker = openCodeWorker();
    if (typeof runTools.assertVariantSendable === 'function') {
      variantSendGuard = runTools.assertVariantSendable;
    }
    if (typeof runTools.assertBudgetSpendable === 'function') {
      budgetSpendGuard = runTools.assertBudgetSpendable;
    }
    approvalsAdapter = runTools.approvals ?? null;
    safetyEmit = runTools.telemetryEmit;
  }
  registerDelegationTools(server, delegation, projects, runTools);
  // MCP stdio does not report stdin EOF as a transport close. Once the
  // client leaves, close our SSE link instead of waiting for a forced kill.
  const close = () => { void server.close().catch(() => {}); };
  server.onclose = () => {
    process.stdin.off('end', close);
    process.stdin.off('close', close);
    void hub.close();
  };
  process.stdin.once('end', close);
  process.stdin.once('close', close);
  await server.connect(new StdioServerTransport());
}

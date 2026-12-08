import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { validateWorkspacePath } from 'agent-rack/dist/security/workspace.js';
import { createDelegation } from './delegation.mjs';
import { createProjectSessions, prepareProjectWorktree, projectChanges, projectWorktreeExists } from './project-sessions.mjs';
import { createHubLink } from './hub-link.mjs';
import { ensureHub, openHubClient, loadSilkaConfig, repoRoot, effectiveAgentRackConfig } from './hub.mjs';
import { findInPath } from './agents/detect.mjs';
import { loadRouting, resolveRouting } from './routing.mjs';
import { silkaConfigDir } from './paths.mjs';
import { stampPrompt } from './mark.mjs';

const schema = (name, description, properties, required = Object.keys(properties)) => ({ name, description, inputSchema: {
  type: 'object', properties, required, additionalProperties: false,
} });
const string = { type: 'string' };
const tools = [
  schema('silka_delegate', 'Inicia una tarea por rol en un workspace registrado y devuelve un ID persistente para el cliente.', {
    workspace: string, role: { enum: ['plan', 'implement', 'review'] }, task: string,
    access: { enum: ['read-only', 'workspace-write'] }, acceptance: string, idempotencyKey: string,
  }),
  schema('silka_delegation_status', 'Consulta el estado y el cierre breve de una sesión propia, sin transcript.', { sessionId: string }),
  schema('silka_delegation_send', 'Envía un mensaje de seguimiento a una sesión propia después del turno actual.', { sessionId: string, text: string }),
];

const projectTools = [
  schema('silka_project_open', 'Abre o recupera una sesión de proyecto y fija el HEAD actual.', {
    workspace: string, name: string, sourceSessionId: string,
  }, ['workspace', 'name']),
  schema('silka_project_find', 'Busca sesiones compartidas por nombre dentro de los proyectos autorizados.', { name: string, origin: string }, []),
  schema('silka_project_status', 'Consulta los IDs y estados de las tareas de una sesión compartida.', { projectSessionId: string }),
];


function error(code, message) {
  return Object.assign(new Error(message), { code });
}


export function registerDelegationTools(server, delegation, projects) {
  const actions = new Map([
    [tools[0].name, delegation.delegate], [tools[1].name, delegation.status], [tools[2].name, delegation.send],
  ]);
  const exposed = projects ? [...tools.map((tool, index) => {
    const properties = { ...tool.inputSchema.properties, projectSessionId: string };
    if (index === 0) {
      return { ...tool, inputSchema: { ...tool.inputSchema, properties,
        required: tool.inputSchema.required.filter((key) => key !== 'workspace'),
        anyOf: [{ required: ['workspace'] }, { required: ['projectSessionId'] }],
      } };
    }
    return { ...tool, inputSchema: { ...tool.inputSchema, properties } };
  }), ...projectTools] : tools;
  if (projects) {
    actions.set('silka_project_open', (args) => projects.open(args, server.getClientVersion()?.name));
    actions.set('silka_project_find', projects.find);
    actions.set('silka_project_status', async (args) => {
      if (!args || Object.keys(args).some((key) => key !== 'projectSessionId')) throw error('E_INPUT', 'Usá projectSessionId.');
      return { ...projects.describe(args.projectSessionId), ...await projects.delegation(args.projectSessionId).listTasks() };
    });
    for (const [index, method] of ['delegate', 'status', 'send'].entries()) {
      const original = actions.get(tools[index].name);
      actions.set(tools[index].name, (args) => {
        if (!args || !Object.hasOwn(args, 'projectSessionId')) return original(args);
        const { projectSessionId, ...rest } = args;
        const group = projects.delegation(projectSessionId);
        return method === 'delegate' ? group.delegateProject(rest) : group[method](rest);
      });
    }
  }
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: exposed }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    let result;
    let isError = false;
    try {
      const fn = actions.get(params.name);
      if (!fn) throw error('E_POLICY', 'Herramienta no habilitada en este conector.');
      result = await fn(params.arguments);
    } catch (err) {
      isError = true;
      const code = typeof err?.code === 'string' && /^E_[A-Z_]+$/.test(err.code) ? err.code : 'E_RUNTIME';
      result = { code, message: code === 'E_RUNTIME' ? 'Error interno del conector.' : err.message };
    }
    return { content: [{ type: 'text', text: JSON.stringify(result) }], ...(isError ? { isError } : {}) };
  });
}

export function supportsSandboxedCodex(config, shim) {
  if (config?.transport !== 'codex_exec_json' || !Array.isArray(config?.args)) return false;
  const args = config.args;
  // Require the shipped shim; it preserves sandbox and delegation depth on resume.
  const tail = path.resolve(String(args[0] ?? '')) === shim && args[1] === 'codex'
    && /^(?:node|node\.exe)$/i.test(path.basename(String(config.command))) ? args.slice(2) : [];
  return tail[0] === 'exec' && tail.includes('--json')
    && tail.slice(1).every((flag) => ['--json', '--skip-git-repo-check'].includes(flag));
}

export async function startDelegationBridge(configFile) {
  if (!configFile || process.env.SILKA_TASK_ID || Number(process.env.SILKA_DEPTH ?? 0) > 0 || process.env.SILKA_AGENT) {
    throw error('E_POLICY', 'El conector requiere configuración local explícita y no se monta dentro de un subagente.');
  }
  const connectorFile = fs.realpathSync(configFile);
  const settings = JSON.parse(fs.readFileSync(connectorFile, 'utf8'));
  const workspaces = settings?.workspaces;
  if (!workspaces || typeof workspaces !== 'object' || Array.isArray(workspaces)
      || !Object.keys(workspaces).length || Object.entries(workspaces).some(([name, root]) => (
        !/^[a-z][a-z0-9-]{0,63}$/.test(name) || typeof root !== 'string' || !path.isAbsolute(root)
      ))) {
    throw error('E_INPUT', 'El archivo local requiere {workspaces: {alias: rutaAbsoluta}}.');
  }
  const hubConfig = loadSilkaConfig();
  const policy = hubConfig.config.security?.executionPolicy ?? 'workspace-write';
  if (!['read-only', 'workspace-write'].includes(policy) || hubConfig.config.security?.requireSseAuth === false
    || hubConfig.config.security?.sanitizeEnv === false) {
    throw error('E_POLICY', 'El conector requiere un hub autenticado, entorno saneado y sin acceso irrestricto.');
  }
  const resolveWorkspace = (alias) => {
    if (!Object.hasOwn(workspaces, alias)) throw error('E_SCOPE', 'Workspace no registrado para este conector.');
    try {
      const root = fs.realpathSync(workspaces[alias]);
      if (!fs.statSync(root).isDirectory()) throw new Error();
      return validateWorkspacePath(root, hubConfig.config.allowedWorkspaces ?? []).canonicalPath;
    } catch {
      throw error('E_SCOPE', 'La ruta canónica del workspace ya no está permitida.');
    }
  };
  const sources = new Set(Object.keys(workspaces).map(resolveWorkspace));
  const shim = path.join(repoRoot(), 'shims', 'agent-shim.mjs');
  const selectAgent = (workspace, role, access) => {
    if (!sources.has(workspace) || (access === 'workspace-write' && policy === 'read-only')) {
      throw error('E_POLICY', 'El conector no autoriza ese acceso.');
    }
    const routed = resolveRouting({ role }, { routing: loadRouting(workspace) });
    const agents = hubConfig.config.agents ?? {};
    const installed = (process.env.CODEX_BIN && fs.existsSync(process.env.CODEX_BIN))
      || ['codex', 'codex.exe', 'codex.cmd'].some((name) => findInPath(name));
    const compatible = (agent) => Object.hasOwn(agents, agent) && supportsSandboxedCodex(agents[agent], shim)
      && installed;
    const agent = [routed.agent, 'codex'].find(compatible);
    if (!agent) throw error('E_POLICY', 'No hay un agente disponible que pueda aplicar este sandbox.');
    return { agent, model: agent === routed.agent ? routed.model : undefined };
  };
  // Never make a new public listener. This connects to the same authenticated loopback hub.
  const hub = createHubLink(async () => {
    const live = await ensureHub();
    const activeConfig = path.join(silkaConfigDir(), 'agent-rack.effective-' + live.port + '.json');
    if (live.port !== hubConfig.port || !isDeepStrictEqual(live.config, hubConfig.config)
      || !isDeepStrictEqual(JSON.parse(fs.readFileSync(activeConfig, 'utf8')), effectiveAgentRackConfig(hubConfig.config))) {
      throw error('E_POLICY', 'Configuración del hub distinta de la revisada. Reiniciá el hub antes de delegar.');
    }
    return openHubClient();
  });

  const connectorId = createHash('sha256').update(connectorFile).digest('hex');
  const dependencies = {
    file: path.join(silkaConfigDir(), 'delegation', connectorId + '.json'),
    resolveWorkspace, selectAgent,
    stamp: (prompt) => stampPrompt(prompt, Math.max(1, Number(process.env.SILKA_MAX_DEPTH) || 1), 'dot'),
    async callHub(name, args) {
      try {
        const result = await hub.callTool(name, args);
        return typeof result === 'string' && name !== 'agent_session_send' ? JSON.parse(result) : result;
      } catch (e) {
        if (name === 'agent_session_status' && /Session '[A-Za-z0-9_-]+' not found/i.test(e.message)) {
          throw error('E_EXPIRED', 'La sesión ya no está en el hub.');
        }
        if (e.code === 'E_POLICY') throw e;
        throw error('E_HUB', 'El hub local no confirmó la operación.');
      }
    },
  };
  const delegation = createDelegation(dependencies);

  const roots = () => Object.keys(workspaces).flatMap((alias) => {
    try { return [{ alias, root: resolveWorkspace(alias) }]; } catch { return []; }
  });
  const projectDirectory = path.join(silkaConfigDir(), 'delegation', 'shared');
  const projects = createProjectSessions({ directory: projectDirectory, roots, resolveWorkspace, ensureReady: () => hub.connect() });
  const byProject = new Map();
  projects.delegation = (id) => {
    const project = projects.requireProject(id);
    if (byProject.has(id)) return byProject.get(id);
    const api = createDelegation({
      ...dependencies,
      file: path.join(projectDirectory, project.id + '.json'),
      resolveWorkspace: () => projects.requireProject(id).root,
      prepareTask: (key) => prepareProjectWorktree(project, key),
      taskChanges: (entry) => projectChanges(project, entry),
      validateTask: (entry) => projectWorktreeExists(project, entry),
    });
    const group = {
      ...api,
      delegateProject(args) {
        if (Object.hasOwn(args, 'workspace') && resolveWorkspace(args.workspace) !== project.root) {
          throw error('E_SCOPE', 'El workspace no corresponde a esta sesión.');
        }
        return api.delegate({ ...args, workspace: 'shared-project' });
      },
    };
    byProject.set(id, group);
    return group;
  };

  const server = new Server({ name: 'silka-delegation', version: '0.1.0' }, { capabilities: { tools: {} } });
  registerDelegationTools(server, delegation, projects);
  server.onclose = () => { void hub.close(); };
  await server.connect(new StdioServerTransport());
}

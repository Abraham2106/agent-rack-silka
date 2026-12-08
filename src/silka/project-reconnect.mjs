import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const cli = fileURLToPath(new URL('./cli.mjs', import.meta.url));
const fullId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const makeError = (code, message) => Object.assign(new Error(code + ': ' + message), { code });

function validateId(projectSessionId) {
  if (typeof projectSessionId !== 'string' || !fullId.test(projectSessionId)) {
    throw makeError('E_INPUT', 'projectSessionId completo requerido.');
  }
}

export async function connectProjectClient(profile, { env = process.env } = {}) {
  const client = new Client({ name: 'silka-project-client', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, 'delegation-mcp', path.resolve(profile)],
    env,
    stderr: 'ignore',
  });
  try {
    await client.connect(transport, { timeout: 10_000 });
  } catch {
    await client.close().catch(() => {});
    throw makeError('E_CONNECTOR', 'No se pudo inicializar el conector local; revisá el perfil y la configuración del hub.');
  }
  return {
    async call(name, args) {
      let raw;
      try {
        raw = await client.callTool({ name, arguments: args }, undefined, { timeout: 15_000 });
      } catch {
        throw makeError('E_CONNECTOR', 'La consulta al conector no se pudo completar.');
      }
      let result;
      try {
        result = raw.structuredContent ?? JSON.parse(raw.content?.find((part) => part.type === 'text')?.text);
        if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error();
      } catch {
        throw makeError('E_RESPONSE', 'Respuesta inválida del conector.');
      }
      if (raw.isError) {
        if (result.code === 'E_NOT_FOUND') {
          throw makeError('E_NOT_FOUND', 'Sesión de proyecto no disponible para este cliente.');
        }
        const code = /^E_[A-Z_]+$/.test(result.code) ? result.code : 'E_CONNECTOR';
        throw makeError(code, 'El conector rechazó la consulta.');
      }
      return result;
    },
    close: () => client.close(),
  };
}

export async function projectStatus(connection, projectSessionId) {
  validateId(projectSessionId);
  const status = await connection.call('silka_project_status', { projectSessionId });
  if (status.projectSessionId !== projectSessionId
      || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(status.baseCommit)
      || !Number.isSafeInteger(status.total) || !Array.isArray(status.tasks)
      || status.total < status.tasks.length) {
    throw makeError('E_RESPONSE', 'Identidad o estado de proyecto no verificable.');
  }
  return status;
}

export async function reconnectProject(profile, projectSessionId) {
  validateId(projectSessionId);
  const connection = await connectProjectClient(profile);
  try {
    return await projectStatus(connection, projectSessionId);
  } finally {
    await connection.close();
  }
}

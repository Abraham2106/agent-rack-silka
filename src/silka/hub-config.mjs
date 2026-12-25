// Leaf module: the small hub-independent helpers that tasks/, merge/ and the
// hub itself all need. They live here (and are re-exported by hub.mjs) so the
// task and merge supervisors do not have to import hub.mjs, which imports them.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_SSE_PORT } from 'agent-rack/dist/config/schema.js';

/**
 * @typedef {{ model?: string, [key: string]: unknown }} AgentRackAgentConfig
 * @typedef {{ port?: number, agents?: Record<string, AgentRackAgentConfig | undefined>, allowedWorkspaces?: string[], security?: { executionPolicy?: string, requireSseAuth?: boolean, sanitizeEnv?: boolean, [key: string]: unknown }, [key: string]: unknown }} AgentRackConfig
 * @typedef {{ root: string, configPath: string, config: AgentRackConfig, port: number, agents: string[] }} SilkaConfig
 */

export function repoRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
}

/** @returns {SilkaConfig} */
export function loadSilkaConfig() {
  const root = repoRoot();
  const configPath = process.env.SILKA_CONFIG
    ? path.resolve(process.env.SILKA_CONFIG)
    : path.join(root, 'agent-rack.config.json');
  if (!fs.existsSync(configPath)) throw new Error('Missing agent-rack.config.json. Run: npm run setup');
  /** @type {AgentRackConfig} */
  let config;
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`${configPath} could not be read: ${detail}`);
  }
  const port = Number.isInteger(config.port) ? /** @type {number} */ (config.port) : DEFAULT_SSE_PORT;
  const agents = Object.keys(config.agents ?? {});
  return { root, configPath, config, port, agents };
}

export { pidAlive } from './lock.mjs';
export { agentEnv, harnessFreeEnv } from './agent-env.mjs';

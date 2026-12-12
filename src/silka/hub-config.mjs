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

/**
 * @returns {SilkaConfig}
 */
export function loadSilkaConfig() {
  const root = repoRoot();
  const configPath = process.env.SILKA_CONFIG
    ? path.resolve(process.env.SILKA_CONFIG)
    : path.join(root, 'agent-rack.config.json');
  if (!fs.existsSync(configPath)) {
    throw new Error('Missing agent-rack.config.json. Run: npm run setup');
  }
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

/**
 * @param {number} pid
 * @returns {boolean}
 */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const e = /** @type {{ code?: unknown } | null | undefined} */ (err);
    return e?.code === 'EPERM';
  }
}

/**
 * No-variable environment of the Harness that launched Silka (TH-11): if the hub is born within
 * Claude Code, would inherit CLAUDE_CODE_* (messaging, email, account ids) and CI,
 * And I'd pass them to every subagent.
 */
/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {Record<string, string | undefined>}
 */
export function harnessFreeEnv(env = process.env) {
  /** @type {Record<string, string | undefined>} */
  const out = {};
  // `silka ui` puts NODE_ENV = production only for your React; it should not reach the agents.
  const uiNodeEnv = env.SILKA_UI_NODE_ENV === '1';
  for (const [key, value] of Object.entries(env)) {
    if (/^CLAUDE_CODE_|^CLAUDECODE$|^CLAUDE_AGENT_SDK_|^CLAUDE_PROJECT_DIR$|^CLAUDE_PID$|^CI$/i.test(key)) continue;
    if (key === 'SILKA_UI_NODE_ENV' || (uiNodeEnv && key === 'NODE_ENV')) continue;
    out[key] = value;
  }
  return out;
}

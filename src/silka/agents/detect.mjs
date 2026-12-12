// Detection of CLIs agents (codex, opencode, cursor): if the binary is in the PATH and if there is
// Just read: do not launch the agent, install anything or play settings.
// `silka doctor` (checkAgentClis) and `silka setup`, so that they both see the same.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Agents that Silka knows: the binary is sought in the shim arguments (e.g. `shim codex exec`). */
export const KNOWN_AGENT_BINS = ['codex', 'opencode', 'cursor'];

/**
 * @typedef {{ agent: string, bin?: string | string[] | null }} AgentBinEntry
 * @typedef {{ agent: string, bin: string | null, installed: boolean, authFile: string | null, session: boolean | null }} DetectedAgent
 * @typedef {{ env?: Record<string, string | undefined>, home?: string }} DetectOpts
 * @typedef {{ args?: unknown, command?: unknown, [key: string]: unknown }} AgentConfigSpec
 */

/**
 * Find an executable in the given PATH (without launching it). In Windows test the usual extensions.
 * @param {string} name
 * @param {Record<string, string | undefined>} [env]
 * @returns {string | null}
 */
export function findInPath(name, env = process.env) {
  const dirs = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.ps1'] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const file = path.join(dir, name + ext);
      try {
        if (fs.statSync(file).isFile()) return file;
      } catch { /* He's not here. */ }
    }
  }
  return null;
}

/**
 * A file of credentials that each CLI leaves when you log in; null if you can't check it.
 * @param {string} agent
 * @param {DetectOpts} [opts]
 * @returns {string | null}
 */
export function authFileFor(agent, { env = process.env, home = os.homedir() } = {}) {
  if (agent === 'codex') return path.join(home, '.codex', 'auth.json');
  if (agent === 'opencode') return path.join(env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'opencode', 'auth.json');
  return null;
}

/**
 * Check a list of `[{ agent, bin }]` agents. Returns, per agent:
 * - installed: the binary is in the PATH;
 * - authFile: credentials path (or null if not checked);
 * - session: true / false if there are credentials or not; null if it cannot be checked.
 */
/**
 * @param {AgentBinEntry[]} entries
 * @param {DetectOpts} [opts]
 * @returns {DetectedAgent[]}
 */
export function detectAgents(entries, { env = process.env, home = os.homedir() } = {}) {
  return entries.map(({ agent, bin }) => {
    // `bin` can be a list of candidates (`cursor-agent` or `agent` installer).
    const candidates = (Array.isArray(bin) ? bin : [bin]).filter(
      /** @param {string | null | undefined} b @returns {b is string} */
      (b) => typeof b === 'string' && b !== '',
    );
    const found = candidates.find((b) => findInPath(b, env)) ?? null;
    const authFile = authFileFor(agent, { env, home });
    const session = authFile ? fs.existsSync(authFile) : null;
    return { agent, bin: found ?? candidates[0] ?? null, installed: Boolean(found), authFile, session };
  });
}

/**
 * Entradas `{ agent, bin }` from section `agents` de agent-rack.config.json.
 * @param {Record<string, AgentConfigSpec | undefined>} [agents]
 * @returns {AgentBinEntry[]}
 */
export function entriesFromConfig(agents = {}) {
  return Object.entries(agents).map(([agent, spec]) => {
    const args = Array.isArray(spec?.args) ? spec.args.map(String) : [];
    const bin = /** @type {string | null} */ (args.find((a) => KNOWN_AGENT_BINS.includes(a)) || spec?.command || null);
    return { agent, bin };
  });
}

// `silka setup`: detects agents, calculates which files of the Silka config would have to be written
// and shows it as diff. By default is --dry-run and writes nothing; only --apply writes, and only
// under silkaConfigDir (). Never touches the global config of agent-rack, Claude or agents (FR-ST-03),
// neither install CLIs nor log in.
import fs from 'node:fs';
import path from 'node:path';
import { detectAgents } from '../agents/detect.mjs';
import { bridgeLaunch } from '../connect.mjs';
import { effectiveAgentRackConfig, loadSilkaConfig } from '../hub.mjs';
import { writeAtomic } from '../lock.mjs';
import { silkaConfigDir } from '../paths.mjs';
import { lineDiff } from './diff.mjs';

/**
 * @typedef {{ command: string, args: string[] }} BridgeLaunch
 * @typedef {{ config: import('../hub.mjs').AgentRackConfig, port: number, bridge: BridgeLaunch, configDir: string }} DesiredFilesInput
 * @typedef {{ file: string, body: string }} DesiredFile
 * @typedef {'crear' | 'actualizar' | 'sin cambios'} SetupAction
 * @typedef {{ file: string, name: string, action: SetupAction, body: string, diff: string[] }} PlannedChange
 * @typedef {{ env?: Record<string, string | undefined>, home?: string, configDir?: string, agents?: import('../agents/detect.mjs').AgentBinEntry[], loadConfig?: () => import('../hub.mjs').SilkaConfig, bridge?: () => BridgeLaunch }} SetupDeps
 * @typedef {{ agent: string, bin: string | null, installed: boolean, session: boolean | null }} SetupAgentReport
 * @typedef {{ agents: SetupAgentReport[], changes: Array<{ file: string, action: SetupAction, diff: string[] }>, applied: boolean, error?: string }} SetupJson
 * @typedef {{ exitCode: number, text: string, json: SetupJson }} SetupResult
 */

/** Agents that setup reports. Cursor installs `cursor-agent` or `agent` according to version. */
export const SETUP_AGENTS = [
  { agent: 'codex', bin: 'codex' },
  { agent: 'opencode', bin: 'opencode' },
  { agent: 'cursor', bin: ['cursor-agent', 'agent'] },
];

const BRIDGE_FILE = 'bridge-mcp.json';

/**
 * Content that setup would leave under the Silka config folder, according to the user config.
 * @param {DesiredFilesInput} input
 * @returns {DesiredFile[]}
 */
export function desiredFiles({ config, port, bridge, configDir }) {
  const effective = `${JSON.stringify(effectiveAgentRackConfig(config), null, 2)}\n`;
  const bridgeBody = `${JSON.stringify({
    mcpServers: { 'agent-rack': { command: bridge.command, args: bridge.args } },
  }, null, 2)}\n`;
  return [
    { file: path.join(configDir, `agent-rack.effective-${port}.json`), body: effective },
    { file: path.join(configDir, BRIDGE_FILE), body: bridgeBody },
  ];
}

/**
 * Compare what you want with what you have.
 * @param {DesiredFile[]} files
 * @param {string} configDir
 * @returns {PlannedChange[]}
 */
export function planChanges(files, configDir) {
  return files.map(({ file, body }) => {
    // Defense: setup never writes outside the Silka config folder.
    const rel = path.relative(path.resolve(configDir), path.resolve(file));
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`setup: path outside the Silka config directory: ${file}`);
    const exists = fs.existsSync(file);
    const before = exists ? fs.readFileSync(file, 'utf8') : null;
    /** @type {SetupAction} */
    const action = !exists ? 'crear' : before === body ? 'sin cambios' : 'actualizar';
    return {
      file,
      name: path.relative(configDir, file).replaceAll('\\', '/'),
      action,
      body,
      diff: action === 'sin cambios' ? [] : lineDiff(before ?? '', body),
    };
  });
}

/**
 * Write only the pending changes. Returns how many files were written.
 * @param {PlannedChange[]} changes
 * @param {string} configDir
 * @returns {number}
 */
export function applyChanges(changes, configDir) {
  let written = 0;
  for (const change of changes) {
    if (change.action === 'sin cambios') continue;
    const rel = path.relative(path.resolve(configDir), path.resolve(change.file));
    if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`setup: path outside the Silka config directory: ${change.file}`);
    writeAtomic(change.file, change.body);
    written += 1;
  }
  return written;
}

/**
 * Run setup. `deps` allows to replace parts in the tests (config, PATH, HOME, bridge).
 * Returns {exitCode, text, json} without printing anything; the text or the JSON is printed by the caller.
 * @param {string[]} [args]
 * @param {SetupDeps} [deps]
 * @returns {SetupResult}
 */
export function runSetup(args = [], deps = {}) {
  const apply = args.includes('--apply');
  const dryRun = args.includes('--dry-run');
  if (apply && dryRun) {
    const error = 'Use either --apply or --dry-run, not both';
    return { exitCode: 1, text: `silka setup: ${error}`, json: { agents: [], changes: [], applied: false, error } };
  }
  const env = deps.env ?? process.env;
  const home = deps.home;
  const configDir = deps.configDir ?? silkaConfigDir();
  const agents = detectAgents(deps.agents ?? SETUP_AGENTS, { env, home }).map(({ agent, bin, installed, session }) => ({
    agent, bin, installed, session,
  }));

  /** @type {import('../hub.mjs').SilkaConfig} */
  let loaded;
  try {
    loaded = (deps.loadConfig ?? loadSilkaConfig)();
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    return { exitCode: 1, text: `silka setup: ${error}`, json: { agents, changes: [], applied: false, error } };
  }

  const bridge = (deps.bridge ?? bridgeLaunch)();
  const changes = planChanges(desiredFiles({ config: loaded.config, port: loaded.port, bridge, configDir }), configDir);
  const pending = changes.filter((c) => c.action !== 'sin cambios');
  let applied = false;
  if (apply && pending.length > 0) {
    applyChanges(changes, configDir);
    applied = true;
  }

  const agentLines = agents.map((a) => {
    if (!a.installed) return `  ${a.agent.padEnd(10)} not installed (no installation attempted)`;
    const session = a.session === null ? 'sign-in could not be checked' : a.session ? 'signed in' : 'not signed in';
    return `  ${a.agent.padEnd(10)} installed, ${session}`;
  });
  /** @type {Record<SetupAction, string>} */
  const actionLabels = { crear: 'create', actualizar: 'update', 'sin cambios': 'unchanged' };
  const changeLines = changes.flatMap((c) => [
    `  ${c.name}: ${actionLabels[c.action] ?? c.action}`,
    ...c.diff.map((line) => `    ${line}`),
  ]);
  const footer = apply
    ? (applied ? `Applied: ${pending.length} file(s) written to ${configDir}.` : 'No changes: Silka is already configured.')
    : (pending.length ? 'Preview (--dry-run): no files were written. To apply, run silka setup --apply' : 'No changes: Silka is already configured.');
  const text = [
    'Agents:', ...agentLines,
    `Files under ${configDir}:`, ...(changeLines.length ? changeLines : ['  (none)']),
    footer,
  ].join('\n');

  return {
    exitCode: 0,
    text,
    json: {
      agents,
      changes: changes.map(({ name, action, diff }) => ({ file: name, action, diff })),
      applied,
    },
  };
}

/**
 * Subcomando `silka setup [--apply|--dry-run] [--json]`.
 * @param {string[]} [args]
 * @returns {number}
 */
export function setupCommand(args = []) {
  const result = runSetup(args);
  if (args.includes('--json')) console.log(JSON.stringify(result.json, null, 2));
  else console.log(result.text);
  return result.exitCode;
}

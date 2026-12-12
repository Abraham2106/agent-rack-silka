import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { graphifyMcpLaunch } from './graph.mjs';
import { repoRoot } from './hub.mjs';
import { writeAtomic } from './lock.mjs';

const IS_WIN = process.platform === 'win32';
export const HARNESSES = ['claude', 'codex', 'cursor', 'opencode'];

/**
 * Node stable to register in other CLIs. If `connect` runs inside an agent
 * (e.g. Cursor uses its own versioned node.exe), process.execPath points to a
 * binary that disappears when you update that agent. We prefer the PATH `node`.
 */
export function stableNode() {
  if (process.env.SILKA_NODE && fs.existsSync(process.env.SILKA_NODE)) return process.env.SILKA_NODE;
  const bundled = /cursor-agent|[\\/]versions[\\/]/i.test(process.execPath);
  if (!bundled) return process.execPath;
  const exe = IS_WIN ? 'node.exe' : 'node';
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir || /cursor-agent/i.test(dir)) continue;
    const candidate = path.join(dir, exe);
    if (fs.existsSync(candidate)) return candidate;
  }
  return process.execPath;
}

export function bridgeLaunch() {
  return {
    command: stableNode(),
    args: [path.join(repoRoot(), 'src', 'silka', 'cli.mjs'), 'bridge'],
  };
}

/**
 * @typedef {{ command: string, args: string[] }} Launch
 * @typedef {{ dryRun: boolean }} HarnessOpts
 * @typedef {{ command?: string | string[], args?: string[], type?: string, enabled?: boolean, [key: string]: unknown }} McpServerEntry
 * @typedef {{ servers?: Record<string, McpServerEntry | undefined>, [key: string]: McpServerEntry | Record<string, McpServerEntry | undefined> | undefined }} McpMap
 * @typedef {{ mcp?: McpMap, mcpServers?: Record<string, McpServerEntry | undefined>, [key: string]: unknown }} ConnectConfig
 */

/**
 * @param {unknown} arg
 * @returns {string}
 */
function quote(arg) {
  const text = String(arg);
  return /\s/.test(text) ? `"${text.replaceAll('"', '\\"')}"` : text;
}

/**
 * @param {string[]} argv
 * @returns {string}
 */
function formatCommand(argv) {
  return argv.map(quote).join(' ');
}

/**
 * @param {string} cmd
 * @param {string[]} args
 * @returns {import('node:child_process').SpawnSyncReturns<string>}
 */
function run(cmd, args) {
  const quoted = IS_WIN ? args.map(quote) : args;
  return spawnSync(cmd, quoted, { encoding: 'utf8', shell: IS_WIN, windowsHide: true, timeout: 45_000 });
}

/**
 * @param {string} cmd
 * @returns {boolean}
 */
function commandExists(cmd) {
  const probe = IS_WIN ? 'where.exe' : 'which';
  const result = spawnSync(probe, [cmd], { encoding: 'utf8', shell: false, windowsHide: true });
  return result.status === 0;
}

function cursorBin() {
  if (commandExists('cursor-agent')) return 'cursor-agent';
  if (commandExists('agent')) return 'agent';
  return null;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function normPath(value) {
  return String(value ?? '').replaceAll('\\', '/').replace(/\/+/g, '/').toLowerCase();
}

/**
 * @param {unknown} command
 * @param {unknown[] | null | undefined} args
 * @returns {boolean}
 */
function sameLaunch(command, args) {
  const want = bridgeLaunch();
  const gotArgs = args || [];
  return normPath(command) === normPath(want.command)
    && normPath(gotArgs[0]) === normPath(want.args[0])
    && gotArgs.map((part) => String(part).toLowerCase()).includes('bridge');
}

/**
 * @param {string} file
 * @returns {string | null}
 */
function backup(file) {
  if (!fs.existsSync(file)) return null;
  const bak = `${file}.bak`;
  if (!fs.existsSync(bak)) fs.copyFileSync(file, bak);
  return bak;
}

/**
 * @param {string} file
 * @returns {ConnectConfig}
 */
function readJson(file) {
  if (!fs.existsSync(file)) return {};
  return /** @type {ConnectConfig} */ (JSON.parse(fs.readFileSync(file, 'utf8')));
}

/**
 * @param {string} file
 * @param {unknown} value
 * @returns {void}
 */
function writeJson(file, value) {
  writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

function cursorConfigPath() {
  return path.join(os.homedir(), '.cursor', 'mcp.json');
}

function opencodeConfigPaths() {
  const dir = path.join(os.homedir(), '.config', 'opencode');
  return [path.join(dir, 'opencode.json'), path.join(dir, 'opencode.jsonc')];
}

/**
 * @param {import('node:child_process').SpawnSyncReturns<string>} result
 * @returns {string}
 */
function outputOf(result) {
  return `${result.stdout || ''}${result.stderr || ''}`;
}

function claudePlan() {
  const launch = bridgeLaunch();
  const remove = ['mcp', 'remove', 'agent-rack'];
  const add = ['mcp', 'add', '--scope', 'user', '--transport', 'stdio', 'agent-rack', '--', launch.command, ...launch.args];
  return { remove, add };
}

function claudeAlready() {
  const result = run('claude', ['mcp', 'get', 'agent-rack']);
  if (result.status !== 0) return false;
  const text = outputOf(result).replaceAll('\\', '/').toLowerCase();
  const launch = bridgeLaunch();
  return text.includes(launch.command.replaceAll('\\', '/').toLowerCase())
    && text.includes('cli.mjs')
    && text.includes('bridge');
}

/**
 * @param {HarnessOpts} opts
 * @returns {string}
 */
function connectClaude({ dryRun }) {
  if (!commandExists('claude')) throw new Error('I didn\'t find the CLI `claude`.');
  const plan = claudePlan();
  const already = claudeAlready();
  if (dryRun) {
    if (already) return 'claude: agent-rack already points to silka bridge; it would not make changes.';
    return [
      'claude: would replace the MCP agent-rack with silka bridge.',
      `  ${formatCommand(['claude', ...plan.remove])}`,
      `  ${formatCommand(['claude', ...plan.add])}`,
    ].join('\n');
  }
  if (already) return 'claude: agent-rack ya apunta a silka bridge.';
  run('claude', plan.remove);
  const added = run('claude', plan.add);
  if (added.status !== 0) throw new Error(`claude mcp add failed.\n${outputOf(added)}`);
  return 'claude: agent-rack ahora es silka bridge.';
}

/**
 * @param {HarnessOpts} opts
 * @returns {string}
 */
function disconnectClaude({ dryRun }) {
  if (!commandExists('claude')) throw new Error('I didn\'t find the CLI `claude`.');
  const remove = ['mcp', 'remove', 'agent-rack'];
  if (dryRun) return `claude: ${formatCommand(['claude', ...remove])}`;
  const result = run('claude', remove);
  if (result.status !== 0 && !/not found|no such|does not exist|couldn't find/i.test(outputOf(result))) {
    throw new Error(`claude mcp remove failed.\n${outputOf(result)}`);
  }
  return 'claude: agent-rack desconectado.';
}

/**
 * @param {string} text
 * @returns {boolean}
 */
function codexEntryMatches(text) {
  const start = String(text).indexOf('[');
  const end = String(text).lastIndexOf(']');
  if (start < 0 || end < start) return false;
  try {
    const list = JSON.parse(text.slice(start, end + 1));
    const entry = (Array.isArray(list) ? list : []).find((item) => item?.name === 'agent-rack');
    const transport = entry?.transport || entry;
    return Boolean(transport && sameLaunch(transport.command, transport.args));
  } catch {
    return false;
  }
}

export function ensureCodexDepthEnv(file = path.join(os.homedir(), '.codex', 'config.toml')) {
  if (!fs.existsSync(file)) return 'codex: there is no config.toml; SILKA_DEPTH is not sent back and the bridge infers the parent session.';
  const text = fs.readFileSync(file, 'utf8');
  const header = text.match(/\[mcp_servers\.agent-rack\][^\S\r\n]*\r?\n/);
  if (!header) return 'codex: agent-rack is not in config.toml.';
  const section = text.match(/\[mcp_servers\.agent-rack\][\s\S]*?(?=\r?\n\[|$)/);
  if (section && /env_vars\s*=/.test(section[0]) && /SILKA_DEPTH/.test(section[0])) {
    return 'codex: SILKA_DEPTH is already sent (env_vars).';
  }
  if (section && /env_vars\s*=/.test(section[0])) {
    return 'codex: agent-rack already has env_vars; I did not replace it. The bridge infers the depth.';
  }
  const next = text.replace(header[0], `${header[0]}env_vars = ["SILKA_DEPTH", "SILKA_AGENT"]\n`);
  fs.writeFileSync(file, next);
  return 'codex: env_vars sends SILKA_DEPTH and SILKA_AGENT to the bridge.';
}

/**
 * @param {HarnessOpts} opts
 * @returns {string}
 */
function connectCodex({ dryRun }) {
  if (!commandExists('codex')) throw new Error('I didn\'t find the CLI `codex`.');
  const launch = bridgeLaunch();
  const listed = run('codex', ['mcp', 'list', '--json']);
  const listText = outputOf(listed);
  if (listed.status === 0 && codexEntryMatches(listText)) {
    const envNote = dryRun
      ? 'codex: env_vars = ["SILKA_DEPTH", "SILKA_AGENT"] if missing.'
      : ensureCodexDepthEnv();
    return dryRun
      ? `codex: agent-rack already points to silka bridge; no changes needed.\n${envNote}`
      : `codex: agent-rack ya apunta a silka bridge.\n${envNote}`;
  }
  const add = ['mcp', 'add', 'agent-rack', '--', launch.command, ...launch.args];
  if (dryRun) {
    const lines = ['codex: would register silka bridge as agent-rack.'];
    if (/agent-rack/.test(listText)) lines.push(`  ${formatCommand(['codex', 'mcp', 'remove', 'agent-rack'])}`);
    lines.push(`  ${formatCommand(['codex', ...add])}`);
    return lines.join('\n');
  }
  if (/agent-rack/.test(listText)) run('codex', ['mcp', 'remove', 'agent-rack']);
  const added = run('codex', add);
  if (added.status !== 0) throw new Error(`codex mcp add failed.\n${outputOf(added)}`);
  const envNote = dryRun ? '' : ensureCodexDepthEnv();
  return envNote ? `codex: agent-rack ahora es silka bridge.\n${envNote}` : 'codex: agent-rack ahora es silka bridge.';
}

/**
 * @param {HarnessOpts} opts
 * @returns {string}
 */
function disconnectCodex({ dryRun }) {
  if (!commandExists('codex')) throw new Error('I didn\'t find the CLI `codex`.');
  if (dryRun) return `codex: ${formatCommand(['codex', 'mcp', 'remove', 'agent-rack'])}`;
  const result = run('codex', ['mcp', 'remove', 'agent-rack']);
  if (result.status !== 0 && !/not found|no such|does not exist/i.test(outputOf(result))) {
    throw new Error(`codex mcp remove failed.\n${outputOf(result)}`);
  }
  return 'codex: agent-rack desconectado.';
}

/**
 * @param {unknown} parsed
 * @returns {McpServerEntry[]}
 */
function opencodeAgentEntries(parsed) {
  if (!parsed || typeof parsed !== 'object') return [];
  const cfg = /** @type {ConnectConfig} */ (parsed);
  const mcp = cfg.mcp;
  if (!mcp || typeof mcp !== 'object') return [];
  /** @type {McpServerEntry[]} */
  const entries = [];
  const direct = mcp['agent-rack'];
  if (direct) entries.push(/** @type {McpServerEntry} */ (direct));
  const servers = mcp.servers;
  if (servers?.['agent-rack']) entries.push(servers['agent-rack']);
  return entries;
}

function opencodeFilesWithServer() {
  return opencodeConfigPaths().filter((file) => {
    if (!fs.existsSync(file)) return false;
    try {
      return opencodeAgentEntries(readJson(file)).length > 0;
    } catch {
      return fs.readFileSync(file, 'utf8').includes('"agent-rack"');
    }
  });
}

function opencodeAlready() {
  for (const file of opencodeConfigPaths()) {
    let entries = [];
    try { entries = opencodeAgentEntries(readJson(file)); } catch { continue; }
    for (const entry of entries) {
      const command = Array.isArray(entry.command) ? entry.command : [entry.command, ...(entry.args || [])].filter(Boolean);
      if (sameLaunch(command[0], command.slice(1))) return true;
    }
  }
  return false;
}

/**
 * @param {HarnessOpts} opts
 * @returns {string}
 */
function connectOpencode({ dryRun }) {
  if (!commandExists('opencode')) throw new Error('I didn\'t find the CLI `opencode`.');
  const launch = bridgeLaunch();
  if (opencodeAlready()) {
    return dryRun
      ? 'opencode: agent-rack already points to silka bridge; it would not make changes.'
      : 'opencode: agent-rack ya apunta a silka bridge.';
  }
  const add = ['mcp', 'add', '--global', 'agent-rack', '--', launch.command, ...launch.args];
  if (dryRun) return `opencode: ${formatCommand(['opencode', ...add])}`;
  const added = run('opencode', add);
  if (added.status === 0) return 'opencode: agent-rack ahora es silka bridge.';
  const files = opencodeFilesWithServer();
  if (!files.length) throw new Error(`opencode mcp add failed.\n${outputOf(added)}`);
  const file = /** @type {string} */ (files[0]);
  const bak = backup(file);
  const parsed = readJson(file);
  parsed.mcp = parsed.mcp || {};
  parsed.mcp['agent-rack'] = {
    type: 'local',
    command: [launch.command, ...launch.args],
    enabled: true,
  };
  writeJson(file, parsed);
  return `opencode: updated agent-rack in ${file}${bak ? ` (backup ${bak})` : ''}.`;
}

/**
 * @param {HarnessOpts} opts
 * @returns {string}
 */
function disconnectOpencode({ dryRun }) {
  const files = opencodeFilesWithServer();
  if (!files.length) return 'opencode: agent-rack ya no estaba.';
  if (dryRun) return files.map((file) => `opencode: remove agent-rack from ${file} (${file}.bak backup)`).join('\n');
  /** @type {string[]} */
  const notes = [];
  for (const file of files) {
    const bak = backup(file);
    try {
      const parsed = readJson(file);
      if (parsed.mcp?.['agent-rack']) delete parsed.mcp['agent-rack'];
      if (parsed.mcp?.servers?.['agent-rack']) delete parsed.mcp.servers['agent-rack'];
      if (parsed.mcp?.servers && Object.keys(parsed.mcp.servers).length === 0) delete parsed.mcp.servers;
      writeJson(file, parsed);
    } catch {
      throw new Error(`Could not edit ${file}. Remove the entry manually. The backup is at ${bak || `${file}.bak`}.`);
    }
    notes.push(`opencode: removed agent-rack from ${file}${bak ? ` (backup ${bak})` : ''}.`);
  }
  return notes.join('\n');
}

/**
 * @param {HarnessOpts} opts
 * @returns {string}
 */
function connectCursor({ dryRun }) {
  const bin = cursorBin();
  if (!bin) throw new Error('I didn\'t find `cursor-agent` or `agent`.');
  const file = cursorConfigPath();
  const launch = bridgeLaunch();
  /** @type {ConnectConfig} */
  const parsed = fs.existsSync(file) ? readJson(file) : {};
  const current = parsed.mcpServers?.['agent-rack'];
  if (current && sameLaunch(current.command, current.args)) {
    return dryRun
      ? `cursor: agent-rack is already in ${file}; it would not make changes.`
      : `cursor: agent-rack is already in ${file}.`;
  }
  if (dryRun) {
    return `cursor: does not support \`mcp add\`. Would update ${file} (backup ${file}.bak) with command=${launch.command} args=${launch.args.join(' ')}`;
  }
  const bak = backup(file);
  parsed.mcpServers = parsed.mcpServers || {};
  parsed.mcpServers['agent-rack'] = { command: launch.command, args: launch.args };
  writeJson(file, parsed);
  return `cursor: registered agent-rack in ${file}${bak ? ` (backup ${bak})` : ''}.`;
}

/**
 * @param {HarnessOpts} opts
 * @returns {string}
 */
function disconnectCursor({ dryRun }) {
  const file = cursorConfigPath();
  if (!fs.existsSync(file)) return 'cursor: mcp.json not found.';
  const parsed = readJson(file);
  if (!parsed.mcpServers?.['agent-rack']) return 'cursor: agent-rack ya no estaba.';
  if (dryRun) return `cursor: remove agent-rack from ${file} (${file}.bak backup)`;
  const bak = backup(file);
  delete parsed.mcpServers['agent-rack'];
  writeJson(file, parsed);
  return `cursor: removed agent-rack from ${file}${bak ? ` (backup ${bak})` : ''}.`;
}

const ACTIONS = {
  claude: { connect: connectClaude, disconnect: disconnectClaude },
  codex: { connect: connectCodex, disconnect: disconnectCodex },
  cursor: { connect: connectCursor, disconnect: disconnectCursor },
  opencode: { connect: connectOpencode, disconnect: disconnectOpencode },
};

/**
 * @param {unknown} text
 * @param {Launch} launch
 * @returns {boolean}
 */
function graphAlready(text, launch) {
  const body = String(text || '').replaceAll('\\', '/').toLowerCase();
  return body.includes(String(launch.command).replaceAll('\\', '/').toLowerCase())
    && launch.args.every((arg) => body.includes(String(arg).replaceAll('\\', '/').toLowerCase()));
}

/**
 * @param {string} name
 * @param {Launch} launch
 * @param {HarnessOpts} opts
 * @returns {string}
 */
function connectGraphOne(name, launch, { dryRun }) {
  if (name === 'claude') {
    if (!commandExists('claude')) return 'graphify: I didn\'t find the CLI claude.';
    const add = ['mcp', 'add', '--scope', 'user', '--transport', 'stdio', 'graphify', '--', launch.command, ...launch.args];
    const current = run('claude', ['mcp', 'get', 'graphify']);
    if (current.status === 0 && graphAlready(outputOf(current), launch)) return 'graphify: claude ya lo tiene.';
    if (dryRun) return `graphify: ${formatCommand(['claude', ...add])}`;
    run('claude', ['mcp', 'remove', 'graphify']);
    const added = run('claude', add);
    if (added.status !== 0) return `graphify: claude mcp add failed.\n${outputOf(added)}`;
    return 'graphify: registered in claude.';
  }
  if (name === 'codex') {
    if (!commandExists('codex')) return 'graphify: I didn\'t find the CLI codex.';
    const add = ['mcp', 'add', 'graphify', '--', launch.command, ...launch.args];
    const listed = run('codex', ['mcp', 'list', '--json']);
    if (listed.status === 0 && graphAlready(outputOf(listed), launch)) return 'graphify: codex ya lo tiene.';
    if (dryRun) return `graphify: ${formatCommand(['codex', ...add])}`;
    if (/graphify/.test(outputOf(listed))) run('codex', ['mcp', 'remove', 'graphify']);
    const added = run('codex', add);
    if (added.status !== 0) return `graphify: codex mcp add failed.\n${outputOf(added)}`;
    return 'graphify: registered in codex.';
  }
  if (name === 'cursor') {
    const file = cursorConfigPath();
    /** @type {ConnectConfig} */
    const parsed = fs.existsSync(file) ? readJson(file) : {};
    const current = parsed.mcpServers?.graphify;
    if (current && graphAlready(JSON.stringify(current), launch)) return `graphify: cursor ya lo tiene en ${file}.`;
    if (dryRun) return `graphify: I would write ${file} command=${launch.command}`;
    const bak = backup(file);
    parsed.mcpServers = parsed.mcpServers || {};
    parsed.mcpServers.graphify = { command: launch.command, args: launch.args };
    writeJson(file, parsed);
    return `graphify: registered in ${file}${bak ? ` (backup ${bak})` : ''}.`;
  }
  const files = opencodeConfigPaths();
  const file = /** @type {string} */ (files.find((item) => fs.existsSync(item)) || files[0]);
  /** @type {ConnectConfig} */
  let parsed = {};
  try { parsed = fs.existsSync(file) ? readJson(file) : {}; } catch { parsed = {}; }
  const current = parsed.mcp?.graphify;
  if (current && graphAlready(JSON.stringify(current), launch)) return `graphify: opencode ya lo tiene en ${file}.`;
  if (dryRun) return `Graphify: I would write ${file}`;
  const bak = backup(file);
  parsed.mcp = parsed.mcp || {};
  parsed.mcp.graphify = { type: 'local', command: [launch.command, ...launch.args], enabled: true };
  writeJson(file, parsed);
  return `graphify: registered in ${file}${bak ? ` (backup ${bak})` : ''}.`;
}

/**
 * @param {string[]} names
 * @param {{ dryRun: boolean, workspace: string }} opts
 * @returns {string}
 */
function connectGraph(names, { dryRun, workspace }) {
  const launch = /** @type {Launch | null} */ (graphifyMcpLaunch(workspace));
  if (!launch) {
    return 'Graphify: not installed. Silka works the same. To install it: pip install --user graphifyy';
  }
  return names.map((name) => connectGraphOne(name, launch, { dryRun })).join('\n');
}

/** @type {Record<string, { connect: (opts: HarnessOpts) => string, disconnect: (opts: HarnessOpts) => string } | undefined>} */
const ACTION_MAP = ACTIONS;

/**
 * @param {string} target
 * @param {{ dryRun?: boolean, withGraph?: boolean, workspace?: string }} [opts]
 * @returns {string}
 */
export function connectHarness(target, { dryRun = false, withGraph = false, workspace = process.cwd() } = {}) {
  const names = target === 'all' ? HARNESSES : [target];
  if (!names.length || names.some((name) => !ACTION_MAP[name])) {
    throw new Error(`Uso: silka connect <${HARNESSES.join('|')}|all>`);
  }
  const lines = names.map((name) => {
    const action = ACTION_MAP[name];
    if (!action) throw new Error(`Uso: silka connect <${HARNESSES.join('|')}|all>`);
    return action.connect({ dryRun });
  });
  if (withGraph) lines.push(connectGraph(names, { dryRun, workspace }));
  return lines.join('\n');
}

/**
 * @param {string} target
 * @param {{ dryRun?: boolean }} [opts]
 * @returns {string}
 */
export function disconnectHarness(target, { dryRun = false } = {}) {
  const names = target === 'all' ? HARNESSES : [target];
  if (!names.length || names.some((name) => !ACTION_MAP[name])) {
    throw new Error(`Uso: silka disconnect <${HARNESSES.join('|')}|all>`);
  }
  return names.map((name) => {
    const action = ACTION_MAP[name];
    if (!action) throw new Error(`Uso: silka disconnect <${HARNESSES.join('|')}|all>`);
    return action.disconnect({ dryRun });
  }).join('\n');
}

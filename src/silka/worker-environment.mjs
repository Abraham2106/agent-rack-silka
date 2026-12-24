// What the hub prepares for a Codex worker, so that its sandbox does not stop ordinary work
// (ADR-0035, "The environment of a Codex worker"): a folder to talk to its team, a browser that answers and quick commands.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { silkaConfigDir } from './paths.mjs';
import { MAILBOX, mailbox } from './worker-mail.mjs';

/** The value of a variable, in the `env` of an agent, that the hub replaces with the path of that browser. */
export const BROWSER = 'silka:browser';
// Where test tools look for a browser. A value of the operator stays.
const COMMON = ['CHROME_PATH', 'CHROME_BIN', 'PUPPETEER_EXECUTABLE_PATH'];
const source = fileURLToPath(new URL('../../shims/browser-launcher.cs', import.meta.url));

/** @returns {string|undefined} */
function installedBrowser() {
  const folders = ['ProgramFiles', 'ProgramFiles(x86)', 'LOCALAPPDATA'].flatMap(name => process.env[name] ?? []);
  return ['Google/Chrome/Application/chrome.exe', 'Microsoft/Edge/Application/msedge.exe']
    .flatMap(file => folders.map(folder => path.join(folder, file))).find(file => fs.existsSync(file));
}

/**
 * Built once, with the compiler that comes with Windows, because only an .exe can stand where a tool expects a browser.
 * @param {string} browser @returns {string|undefined}
 */
export function browserLauncher(browser) {
  const compiler = ['Framework64', 'Framework'].map(name => path.join(process.env.SystemRoot ?? 'C:/Windows', 'Microsoft.NET', name, 'v4.0.30319', 'csc.exe'))
    .find(file => fs.existsSync(file));
  if (!compiler) return undefined;
  const key = createHash('sha256').update(fs.readFileSync(source)).update(browser).digest('hex').slice(0, 16);
  const dir = path.join(silkaConfigDir(), 'worker-browser', key);
  const file = path.join(dir, 'chrome.exe');
  if (!fs.existsSync(file)) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'browser.txt'), browser);
    const built = path.join(dir, `build-${process.pid}.exe`);
    execFileSync(compiler, ['-nologo', '-optimize', '-out:' + built, source], { windowsHide: true, timeout: 60000, stdio: 'pipe' });
    fs.renameSync(built, file);
  }
  return file;
}

/** @type {string|null|undefined} null when this computer cannot have one */
let launcher;
/**
 * Chrome cannot start its own sandbox inside the one of Codex on Windows: it opens, and no page ever
 * answers. The launcher starts the installed one without it.
 * @returns {string|undefined}
 */
export function workerBrowser() {
  if (launcher !== undefined && (launcher === null || fs.existsSync(launcher))) return launcher ?? undefined;
  launcher = null;
  const browser = process.platform === 'win32' ? installedBrowser() : undefined;
  try { launcher = (browser && browserLauncher(browser)) ?? null; }
  catch (e) { console.error('No browser for the workers', e instanceof Error ? e.message.slice(0, 160) : 'error'); }
  return launcher ?? undefined;
}

/**
 * @param {Record<string,string>} env what the configuration of the agent sets
 * @param {Pick<import('./codex-commits.mjs').CommitAccess,'browser'|'box'|'local'>} given
 * @returns {Record<string,string>}
 */
export function workerEnv(env, { browser, box, local }) {
  // Messages have their folder, so nothing needs the way out of the sandbox. The operator can still open it.
  /** @type {Record<string,string>} */
  const given = { SILKA_CODEX_ESCALATION: '0', ...(local ? { LOCALAPPDATA: local } : {}), ...env, ...(box ? { [MAILBOX]: box } : {}) };
  for (const [name, value] of Object.entries(env)) {
    if (value !== BROWSER) continue;
    if (browser) given[name] = browser; else delete given[name];
  }
  if (browser) for (const name of COMMON) given[name] ??= browser;
  return given;
}

/**
 * On Windows, before every command, Codex checks file by file the programs of its desktop app, which it
 * looks for in LOCALAPPDATA: thousands of files and most of the time of a command, for something that no
 * worker uses. Codex gets an empty folder there, and the commands of the worker still get the true one.
 * @param {Record<string,string>} env what the configuration of the agent sets
 * @param {Pick<import('./codex-commits.mjs').CommitAccess,'local'>} given
 * @returns {string[]}
 */
export function workerArgs(env, { local }) {
  const own = env.LOCALAPPDATA ?? process.env.LOCALAPPDATA;
  return local && own ? ['-c', 'shell_environment_policy.set.LOCALAPPDATA=' + JSON.stringify(own)] : [];
}

/** @returns {string|undefined} */
function emptyLocal() {
  if (process.platform !== 'win32') return undefined;
  const dir = path.join(silkaConfigDir(), 'worker-local');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * @param {import('./codex-commits.mjs').CommitAccess} access @param {string} taskId
 * @returns {import('./codex-commits.mjs').CommitAccess}
 */
export function prepareEnvironment(access, taskId) {
  const box = mailbox(taskId);
  fs.mkdirSync(box, { recursive: true, mode: 0o700 });
  return { ...access, writable: [...access.writable, box.replaceAll('\\', '/')], box, browser: workerBrowser(), local: emptyLocal() };
}

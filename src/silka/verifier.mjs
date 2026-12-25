import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { MAX_VERIFICATION_BYTES } from './evidence.mjs';
import { withFileLock, writeAtomic } from './lock.mjs';
import { projectArtifactIdentity } from './project-sessions.mjs';
import { aside } from './aside.mjs';
import { gitRun } from './tasks/git.mjs';
import { runNodeChecks } from './tasks/verify.mjs';

/** @param {string} cwd @param {...string} args */
function git(cwd, ...args) {
  const result = gitRun(cwd, args);
  if (!result.ok) throw new Error('Git could not prepare the verification snapshot.');
  return result.stdout.trimEnd();
}

/** The worktree is at this commit, with nothing changed or untracked. One call, because each process costs time. @param {string} cwd @param {string} commit */
const cleanAt = (cwd, commit) => {
  const lines = git(cwd, 'status', '--porcelain=v2', '--branch', '--untracked-files=all').split('\n');
  return lines.includes('# branch.oid ' + commit) && lines.every(line => line.startsWith('# '));
};

/** @param {string} file */
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

/** @param {string} file */
const plainPath = file => /^[\w.][\w./-]*$/.test(file) && !file.split('/').some(p => !p || p === '..' || p === '.');

/** What a check can run and protect. A grant is held to the same when the hub starts. @param {string[]} files @param {string[]} protect */
export const checkable = (files, protect) => files.length > 0 && [...files, ...protect].every(plainPath) && files.every(file => /\.[cm]?js$/.test(file));

/** @param {import('./ensemble-checks.mjs').CheckPlan} [plan] */
export const plannedFiles = plan => (plan?.tests ?? []).map(test => typeof test === 'string' ? test : test.file);

/** @type {Map<string, Set<string>>} the files of a commit never change */
const trees = new Map();

/** @param {string} commit */
const listTree = commit => ['ls-tree', '-r', '--name-only', '-z', commit];

/** @param {string} commit @param {{ok:boolean, stdout:string}} listed */
function keepTree(commit, listed) {
  const files = new Set(listed.ok ? listed.stdout.split('\0') : []);
  if (trees.size > 500) trees.clear();
  if (files.size) trees.set(commit, files);
  return files;
}

/** Reads the files of a commit before `fittingTests` needs them, without stopping the hub. @param {string} root @param {string} commit */
export async function readTree(root, commit) {
  if (!trees.has(commit)) keepTree(commit, await aside('gitRun', root, listTree(commit)));
}

/**
 * The tests of the plan that this commit has all the files for. None when Git cannot read it.
 * @param {import('./ensemble-checks.mjs').CheckPlan} plan @param {string} root @param {string} commit
 */
export function fittingTests(plan, root, commit) {
  const files = trees.get(commit) ?? keepTree(commit, gitRun(root, listTree(commit)));
  return files.size ? plan.tests.flatMap(test => typeof test === 'string' ? test : test.needs.every(file => files.has(file)) ? test.file : []) : [];
}

const toolingFiles = new Set(['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock',
  'pnpm-lock.yaml', 'bun.lock', 'bun.lockb', '.npmrc']);
const testDirectories = new Set(['test', 'tests', '__tests__']);

// Files that can decide a result without being a named test: package.json,
// lockfiles, .npmrc, *.config.*, anything under a test directory, and the
// neighbours of a named test. A hint for the operator, never a verdict.
/** @param {string} file @param {string[]} tests */
function looksLikeTestSupport(file, tests) {
  const directory = path.posix.dirname(file);
  const name = path.posix.basename(file);
  return toolingFiles.has(name) || /.\.config\../.test(name)
    || directory.split('/').some(part => testDirectories.has(part))
    || tests.some(test => path.posix.dirname(test) === directory);
}

/**
 * What a verdict is tied to: a turn that ended and a clean worktree at that commit. Null when it is something else.
 * @param {string} directory @param {string} projectId @param {string} sessionId @param {string} commit
 * @param {(sessionId:string)=>Promise<{status:string,turnCount:number}>} status
 */
async function readDelivery(directory, projectId, sessionId, commit, status) {
  const info = await status(sessionId);
  // How the turn ended says nothing about a commit in a clean worktree: one that ran out of time can hold finished work.
  if (!['completed', 'cancelled', 'failed', 'interrupted'].includes(info.status)
    || !Number.isSafeInteger(info.turnCount) || info.turnCount < 1) return null;
  const registry = read(path.join(directory, 'projects.json'));
  const ledger = read(path.join(directory, projectId + '.json'));
  if (registry.version !== 1 || ledger.version !== 1) return null;
  const project = registry.projects.find(/** @param {{id:string}} p */ p => p.id === projectId);
  const entries = Object.values(ledger.entries).filter(e => e.sessionId === sessionId);
  const entry = entries[0];
  if (!project || entries.length !== 1 || !/^[a-f0-9]{64}$/.test(entry.criterionDigest)) return null;
  const artifact = projectArtifactIdentity(project, entry);
  const cwd = entry.worktreePath;
  if (!artifact || !cleanAt(cwd, commit)) return null;
  return { cwd, base: entry.baseCommit ?? project.baseCommit, turn: info.turnCount, artifact,
    criterionDigest: entry.criterionDigest, writes: entry.access === 'workspace-write' };
}

const COPY = 'silka-check-';
/** A check that died with its hub leaves its copy of the repository. None runs for more than an hour, so an older one is nobody's. */
function sweepCopies() {
  const root = os.tmpdir();
  for (const name of fs.readdirSync(root)) {
    if (!name.startsWith(COPY)) continue;
    const copy = path.join(root, name);
    try { if (Date.now() - fs.statSync(copy).mtimeMs > 3 * 3600000) fs.rmSync(copy, { recursive: true, force: true }); } catch { /* Another check removed it, or something still holds it. */ }
  }
}

/**
 * @param {string} directory Shared delegation directory.
 * @param {string[]} args
 * @param {(id:string)=>Promise<{status:string,turnCount:number,exitCode?:number|null}>} status
 */
export async function verifySession(directory, args, status) {
  const [projectId, sessionId, commit, ...rest] = args;
  /** @type {string[]} */
  const files = [];
  /** @type {string[]} */
  const protect = [];
  let minutes = 2;
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === '--protect') protect.push(rest[++i] ?? '');
    else if (rest[i] === '--minutes') minutes = Number(rest[++i]);
    else files.push(/** @type {string} */ (rest[i]));
  }
  if (!projectId || !sessionId || !commit || ![projectId, sessionId].every(id => /^[\w-]{8,128}$/.test(id))
    || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)
    || !checkable(files, protect) || !(minutes >= 1 && minutes <= 60)) {
    throw new Error('Usage: silka verify <projectId> <sessionId> <full-commit> <test-file>... [--protect <path>]... [--minutes <1-60>]');
  }
  const snapshot = () => readDelivery(directory, projectId, sessionId, commit, status);

  const startedAt = new Date().toISOString();
  const initial = await snapshot();
  if (!initial) return { outcome: 'stale', reason: 'Expected a turn that ended and a clean worktree at the supplied commit.' };
  const { cwd, base, turn, artifact, criterionDigest, writes } = initial;
  const ref = randomUUID();
  const dir = path.join(directory, projectId, 'verification');
  const current = path.join(dir, sessionId + '.json');
  const binding = { version: 1, sessionId, turn, artifact, criterionDigest, source: 'verifier', ref, commit,
    executor: 'operator', startedAt };
  const pending = { ...binding, outcome: 'not_run' };
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = current + '.lock';
  withFileLock(lock, () => writeAtomic(current, JSON.stringify(pending)));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), COPY));
  sweepCopies();
  /** @type {{ outcome: string, reason?: string, failures?: import('./tasks/verify.mjs').CheckFailure[], moreFailures?: number }} */
  let result;
  /** @type {string[]} */
  let unreviewed = [];
  /** @type {import('./tasks/verify.mjs').NodeCheckAudit} */
  let audit = { command: null, exitCode: null, testsRun: 0, outputHash: null };
  try {
    git(cwd, 'merge-base', '--is-ancestor', base, commit);
    const changed = git(cwd, 'diff', '--no-renames', '--ignore-submodules=none', '--name-only', '-z', base, commit, '--').split('\0').filter(Boolean);
    const guarded = [...files, ...protect].map(f => f.toLowerCase());
    /** @param {string} file */
    const isGuarded = file => guarded.some(g => file.toLowerCase() === g || file.toLowerCase().startsWith(g + '/'));
    unreviewed = changed.filter(f => !isGuarded(f) && looksLikeTestSupport(f, files));
    if (writes && !changed.length) {
      // The tests would only be measuring the base commit.
      result = { outcome: 'not_run', reason: 'no-delivery' };
    } else if (changed.some(isGuarded)) {
      result = { outcome: 'not_run', reason: 'needs-human-review' };
    } else {
      git(temp, 'clone', '--quiet', '--no-local', '--no-checkout', '--', cwd, '.');
      git(temp, 'checkout', '--quiet', '--detach', commit);
      if (!cleanAt(temp, commit)) throw new Error('Unexpected verification checkout.');
      const index = git(temp, 'ls-files', '--stage', '-z', '--', ...files, ...protect).split('\0').filter(Boolean);
      /** What Git tracks at this path or under it, one line for each file. @param {string} file */
      const tracked = file => index.filter(line => (line.slice(line.indexOf('\t') + 1) + '/').startsWith(file + '/'));
      if (!files.every(f => tracked(f)[0]?.startsWith('100'))) result = { outcome: 'not_run', reason: 'missing-test' };
      // Protecting a path that does not exist protects nothing: likely a typo.
      else if (!protect.every(f => tracked(f).length)) result = { outcome: 'not_run', reason: 'missing-protected' };
      // Git does not see a change behind a link or inside a submodule at this path.
      else if (protect.some(f => tracked(f).some(line => !line.startsWith('100')))) {
        result = { outcome: 'not_run', reason: 'unsupported-protected' };
      }
      else {
        const { outcome, reason, failures, moreFailures, ...ran } = runNodeChecks(temp, files, minutes * 60000);
        audit = ran;
        result = { outcome, ...(reason ? { reason } : {}), ...(failures ? { failures } : {}), ...(moreFailures ? { moreFailures } : {}) };
      }
    }
    if (JSON.stringify(await snapshot()) !== JSON.stringify(initial)) result = { outcome: 'stale' };
  } catch {
    result = { outcome: 'not_run', reason: 'snapshot-or-runner-error' };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
  return withFileLock(lock, () => {
    const currentAttempt = read(current).ref === ref;
    const verdict = currentAttempt ? result : { outcome: 'stale' };
    const record = { ...binding, ...verdict, unreviewed, ...audit, finishedAt: new Date().toISOString() };
    writeAtomic(path.join(dir, 'attempts', ref + '.json'), JSON.stringify({ ...record, files, protect }));
    if (currentAttempt) {
      // The gate reads a bounded file. What does not fit stays in the attempt: first the audit, then the failures.
      const texts = [record, { ...binding, ...verdict }, { ...binding, ...verdict, failures: undefined }].map(r => JSON.stringify(r));
      writeAtomic(current, texts.find(text => Buffer.byteLength(text) <= MAX_VERIFICATION_BYTES) ?? texts.at(-1) ?? '');
    }
    return record;
  });
}

/**
 * A person read the commit and accepts it. The gate opens as with a check, and the record says that nothing ran.
 * @param {string} directory @param {string[]} args @param {(sessionId:string)=>Promise<{status:string,turnCount:number}>} status
 */
export async function approveSession(directory, args, status) {
  const [projectId = '', sessionId = '', commit = '', ...reason] = args;
  const note = reason.join(' ').trim();
  if (![projectId, sessionId].every(id => /^[\w-]{8,128}$/.test(id)) || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) || !note || note.length > 500) {
    throw new Error('Usage: silka approve <projectId> <sessionId> <full-commit> <why>');
  }
  const delivery = await readDelivery(directory, projectId, sessionId, commit, status);
  if (!delivery) return { outcome: 'stale', reason: 'Expected a turn that ended and a clean worktree at the supplied commit.' };
  const { turn, artifact, criterionDigest } = delivery;
  const ref = randomUUID();
  const dir = path.join(directory, projectId, 'verification');
  const current = path.join(dir, sessionId + '.json');
  const at = new Date().toISOString();
  const record = { version: 1, sessionId, turn, artifact, criterionDigest, source: 'human', ref, commit, executor: 'operator',
    outcome: 'passed', reason: note, command: null, exitCode: null, testsRun: 0, outputHash: null, startedAt: at, finishedAt: at };
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return withFileLock(current + '.lock', () => {
    writeAtomic(path.join(dir, 'attempts', ref + '.json'), JSON.stringify(record));
    writeAtomic(current, JSON.stringify(record));
    return record;
  });
}

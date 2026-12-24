import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { withFileLock, writeAtomic } from './lock.mjs';
import { projectArtifactIdentity } from './project-sessions.mjs';
import { gitRun } from './tasks/git.mjs';
import { runNodeChecks } from './tasks/verify.mjs';

/** @param {string} cwd @param {...string} args */
function git(cwd, ...args) {
  const result = gitRun(cwd, args);
  if (!result.ok) throw new Error('Git could not prepare the verification snapshot.');
  return result.stdout.trimEnd();
}

/** @param {string} file */
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));

/**
 * @param {string} directory Shared delegation directory.
 * @param {string[]} args
 * @param {(id:string)=>Promise<{status:string,turnCount:number,exitCode?:number|null}>} status
 */
export async function verifySession(directory, args, status) {
  const [projectId, sessionId, commit, ...files] = args;
  if (!projectId || !sessionId || !commit || ![projectId, sessionId].every(id => /^[\w-]{8,128}$/.test(id))
    || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) || !files.length
    || files.some(file => !/^[\w.][\w./-]*\.[cm]?js$/.test(file) || file.split('/').some(p => !p || p === '..' || p === '.'))) {
    throw new Error('Usage: silka verify <projectId> <sessionId> <full-commit> <test-file>...');
  }
  const snapshot = async () => {
    const info = await status(sessionId);
    if (info.status !== 'completed' || (info.exitCode != null && info.exitCode !== 0)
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
    if (!artifact || git(cwd, 'rev-parse', 'HEAD') !== commit
      || git(cwd, 'status', '--porcelain', '--untracked-files=all')) return null;
    return { cwd, base: entry.baseCommit ?? project.baseCommit, turn: info.turnCount, artifact, criterionDigest: entry.criterionDigest };
  };

  const initial = await snapshot();
  if (!initial) return { outcome: 'stale', reason: 'Expected a completed turn and a clean worktree at the supplied commit.' };
  const { cwd, base, turn, artifact, criterionDigest } = initial;
  const ref = randomUUID();
  const dir = path.join(directory, projectId, 'verification');
  const current = path.join(dir, sessionId + '.json');
  const binding = { version: 1, sessionId, turn, artifact, criterionDigest, source: 'verifier', ref, commit };
  const pending = { ...binding, outcome: 'not_run' };
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = current + '.lock';
  withFileLock(lock, () => writeAtomic(current, JSON.stringify(pending)));
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-check-'));
  /** @type {{ outcome: string, reason?: string }} */
  let result;
  try {
    git(cwd, 'merge-base', '--is-ancestor', base, commit);
    const changed = git(cwd, 'diff', '--no-renames', '--name-only', '-z', base, commit, '--').split('\0');
    const protectedFiles = new Set(files.map(f => f.toLowerCase()));
    const touched = changed.some(f => protectedFiles.has(f.toLowerCase()));
    if (touched) {
      result = { outcome: 'not_run', reason: 'needs-human-review' };
    } else {
      git(temp, 'clone', '--quiet', '--no-local', '--no-checkout', '--', cwd, '.');
      git(temp, 'checkout', '--quiet', '--detach', commit);
      if (git(temp, 'rev-parse', 'HEAD') !== commit || git(temp, 'status', '--porcelain')) {
        throw new Error('Unexpected verification checkout.');
      }
      result = files.every(f => git(temp, 'ls-files', '--stage', '--', f).startsWith('100'))
        ? runNodeChecks(temp, files) : { outcome: 'not_run', reason: 'missing-test' };
    }
    if (JSON.stringify(await snapshot()) !== JSON.stringify(initial)) result = { outcome: 'stale' };
  } catch {
    result = { outcome: 'not_run', reason: 'snapshot-or-runner-error' };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
  return withFileLock(lock, () => {
    const currentAttempt = read(current).ref === ref;
    const record = { ...binding, ...(currentAttempt ? result : { outcome: 'stale' }) };
    writeAtomic(path.join(dir, 'attempts', ref + '.json'), JSON.stringify({ ...record, files }));
    if (currentAttempt) writeAtomic(current, JSON.stringify(record));
    return record;
  });
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { inferSetupCommands } from './infer-setup.mjs';
import { nodeLockfilesMatch } from './worktree-cleanup.mjs';
import { runSetupCommands } from './verify.mjs';

function parseSetupCommands(raw) {
  if (raw == null || raw === '') return [];
  if (Array.isArray(raw)) return raw.map(String).filter(Boolean);
  return String(raw).split(/\n|&&/).map((s) => s.trim()).filter(Boolean);
}

/**
 * @returns {{ mode: 'link'|'install', commands: string[], source: 'declarado'|'inferido'|'ninguno' }}
 */
export function resolveSetupSpec(declared, { repoRoot: _repoRoot, worktreePath, defaultMode = 'install' } = {}) {
  let mode = defaultMode === 'link' ? 'link' : 'install';
  let commands = [];
  let source = 'ninguno';

  if (typeof declared === 'string' || Array.isArray(declared)) {
    commands = parseSetupCommands(declared);
    source = commands.length ? 'declarado' : 'ninguno';
  } else if (declared && typeof declared === 'object') {
    if (declared.mode === 'link' || declared.mode === 'install') mode = declared.mode;
    const raw = declared.commands ?? declared.setup;
    commands = parseSetupCommands(raw);
    if (commands.length) source = 'declarado';
  }

  const cwd = worktreePath ? path.resolve(worktreePath) : null;
  if (!commands.length && cwd) {
    const inferred = inferSetupCommands(cwd);
    if (inferred.length) {
      commands = inferred;
      source = 'inferido';
    }
  }

  return { mode, commands, source };
}

export function tryLinkNodeModules(repoRoot, worktreePath) {
  const main = path.resolve(repoRoot);
  const wt = path.resolve(worktreePath);
  const src = path.resolve(main, 'node_modules');
  const dst = path.resolve(wt, 'node_modules');
  if (!fs.existsSync(src)) return { ok: false, reason: 'sin_node_modules_principal' };
  if (!nodeLockfilesMatch(main, wt)) return { ok: false, reason: 'lockfile_distinto' };
  if (fs.existsSync(dst)) {
    return { ok: true, linked: false, already: true };
  }
  try {
    fs.symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir');
    return { ok: true, linked: true };
  } catch (err) {
    return { ok: false, reason: 'symlink_falló', detail: String(err) };
  }
}

export function runSetupWithEvidence(repoRoot, logId, cwd, setupSpec, {
  timeoutMs = 120_000,
  env = {},
  repoRootForLink,
  shell = null,
} = {}) {
  const mainRoot = repoRootForLink || repoRoot;
  const resolved = typeof setupSpec?.mode === 'string'
    ? setupSpec
    : resolveSetupSpec(setupSpec, { repoRoot: mainRoot, worktreePath: cwd });
  const items = [];

  if (resolved.mode === 'link') {
    const link = tryLinkNodeModules(mainRoot, cwd);
    if (link.ok && (link.linked || link.already)) {
      const detail = link.linked ? 'link:node_modules' : 'link:node_modules (ya existía)';
      items.push({
        kind: 'setup',
        ok: true,
        cmd: detail,
        exitCode: 0,
        durationMs: 0,
        ref: null,
      });
      if (!resolved.commands.length || link.linked || link.already) {
        return { ok: true, items, setupRef: null, source: resolved.source };
      }
    }
  }

  if (!resolved.commands.length) {
    return { ok: true, items, skipped: true, source: resolved.source };
  }

  return { ...runSetupCommands(repoRoot, logId, cwd, resolved.commands, { timeoutMs, env, shell }), source: resolved.source };
}

/** task setup: default install; integration can pass defaultMode link via plan. */
/**
 * task setup. By default `link`: if the log matches the main repo is
 * link your node_modules (instant); if not, it is installed with the inverted commands.
 */
export function setupForTask(task, repoRoot) {
  return resolveSetupSpec(task.setup, {
    repoRoot,
    worktreePath: task.worktreePath,
    defaultMode: task.setupMode || 'link',
  });
}

/** Lockfiles that, if changed, force the setup to be repeated before checking. */
const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock', 'Cargo.lock', 'poetry.lock', 'uv.lock', 'requirements.txt', 'go.sum'];

/**
 * worktree log (root and a subfolder level, e.g. sdk /).
 * Without lockfiles, return the "nothing" print, stable.
 */
export function lockfileHash(dir) {
  const h = crypto.createHash('sha1');
  const visit = (base, rel) => {
    for (const name of LOCKFILES) {
      const file = path.join(base, name);
      try {
        if (fs.statSync(file).isFile()) h.update(`${rel}${name}\0`).update(fs.readFileSync(file)).update('\0');
      } catch { /* no existe */ }
    }
  };
  visit(dir, '');
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      visit(path.join(dir, entry.name), `${entry.name}/`);
    }
  } catch { /* carpeta ilegible */ }
  return h.digest('hex').slice(0, 16);
}

export function setupForIntegration(integration, repoRoot, worktreePath) {
  const declared = integration?.setup ?? { mode: 'link' };
  return resolveSetupSpec(declared, {
    repoRoot,
    worktreePath,
    defaultMode: 'link',
  });
}
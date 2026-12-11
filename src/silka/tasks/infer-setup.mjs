import fs from 'node:fs';
import path from 'node:path';

/**
 * Infiere setup commands according to lockfile (Node). Python: nothing but explicit statement.
 * @param {string} worktreePath
 * @returns {string[]}
 */
export function inferSetupCommands(worktreePath) {
  const root = path.resolve(worktreePath);
  if (fs.existsSync(path.join(root, 'package-lock.json'))) return ['npm ci'];
  if (fs.existsSync(path.join(root, 'pnpm-lock.yaml'))) return ['pnpm install --frozen-lockfile'];
  if (fs.existsSync(path.join(root, 'yarn.lock'))) return ['yarn install --frozen-lockfile'];
  return [];
}
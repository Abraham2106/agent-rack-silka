// Startup failure hint (P2): a missing dependency must not surface to MCP
// clients as a bare "Connection closed". Zero imports on purpose: cli.mjs can
// load this before any heavy/dynamic import fails.

/**
 * One stderr line for ERR_MODULE_NOT_FOUND failures, or null for anything else.
 * @param {{ code?: string, message?: string } | null | undefined} err
 * @returns {string | null}
 */
export function missingDepsHint(err) {
  if (!err || err.code !== 'ERR_MODULE_NOT_FOUND') return null;
  const message = String(err.message ?? '');
  const named = /Cannot find (?:package|module) '([^']+)'/.exec(message)?.[1]
    || /Cannot find module '([^']+)'/.exec(message)?.[1]
    || 'a dependency';
  const pkg = named.startsWith('.') || named.startsWith('/') || /^[a-zA-Z]:/.test(named)
    ? 'a dependency'
    : named;
  return `[silka] Missing dependencies (${pkg}). Run \`npm install\` in the Silka repo (and \`npm run setup\` if agent-rack.config.json is missing), then retry.`;
}

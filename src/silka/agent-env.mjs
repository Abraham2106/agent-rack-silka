// Alone in its file: the shim runs once for each turn and needs nothing else of the hub configuration.

/**
 * No-variable environment of the Harness that launched Silka (TH-11): if the hub is born within
 * Claude Code, would inherit CLAUDE_CODE_* (messaging, email, account ids) and CI,
 * And I'd pass them to every subagent.
 */
/**
 * For the operator's own processes (hub, task checks, workspace recipes): they keep
 * publication credentials, which a private registry or git over ssh needs.
 * @param {Record<string, string | undefined>} [env] @returns {Record<string, string | undefined>}
 */
export function harnessFreeEnv(env = process.env) {
  /** @type {Record<string, string | undefined>} */
  const out = {};
  // `silka ui` puts NODE_ENV = production only for your React; it should not reach the agents.
  const uiNodeEnv = env.SILKA_UI_NODE_ENV === '1';
  for (const [key, value] of Object.entries(env)) {
    if (/^SILKA_(?:ENSEMBLE_PROFILE|AUTHORITY_POLICY|ENSEMBLE_KEY)$/i.test(key)) continue;
    if (/^CLAUDE_CODE_|^CLAUDECODE$|^CLAUDE_AGENT_SDK_|^CLAUDE_PROJECT_DIR$|^CLAUDE_PID$|^CI$/i.test(key)) continue;
    if (key === 'SILKA_UI_NODE_ENV' || (uiNodeEnv && key === 'NODE_ENV')) continue;
    out[key] = value;
  }
  return out;
}

/**
 * For a launched agent: it delivers a commit, so it gets nothing that could publish one.
 * @param {Record<string, string | undefined>} [env] @returns {Record<string, string | undefined>}
 */
export function agentEnv(env = process.env) {
  return Object.fromEntries(Object.entries(harnessFreeEnv(env)).filter(([key]) =>
    !/^(?:GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|GITLAB_TOKEN|GL_TOKEN|NPM_TOKEN|NODE_AUTH_TOKEN|GIT_ASKPASS|SSH_AUTH_SOCK)$/i.test(key)));
}

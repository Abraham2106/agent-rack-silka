// Default-off feature flags for the non-keep run features (mission
// supervisor, decision gate, send-turn reservation and event-driven wake
// stay always on and are deliberately absent here). Every flag defaults
// OFF: unset, '0', or any value other than '1'/'true' means the feature
// is not exposed, its separable module is not imported on startup/gate
// paths, no feature state is allocated, and no feature writes occur.
// Setting a flag to '1' in the owning process env (bridge for MCP
// tools, CLI process for CLI loops/commands) reproduces the pre-flag
// behavior for that feature only.

export const RUN_FEATURE_FLAGS = Object.freeze({
  sync: 'SILKA_RUN_SYNC',
  autosync: 'SILKA_RUN_AUTOSYNC',
  a2a: 'SILKA_RUN_A2A',
  memory: 'SILKA_RUN_MEMORY',
  selfEdit: 'SILKA_RUN_SELFEDIT',
  snapshots: 'SILKA_RUN_SNAPSHOTS',
  scheduler: 'SILKA_RUN_SCHEDULER',
  variants: 'SILKA_RUN_VARIANTS',
  budgets: 'SILKA_RUN_BUDGETS',
});

/**
 * @typedef {'sync' | 'autosync' | 'a2a' | 'memory' | 'selfEdit' | 'snapshots' | 'scheduler' | 'variants' | 'budgets'} RunFeatureKey
 */

/**
 * @param {RunFeatureKey} key
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
export function runFeatureEnabled(key, env = process.env) {
  const name = RUN_FEATURE_FLAGS[key];
  if (!name) throw Object.assign(new Error('Unknown run feature flag: ' + String(key)), { code: 'E_INPUT' });
  const value = env?.[name];
  return value === '1' || (typeof value === 'string' && value.trim().toLowerCase() === 'true');
}

// All nine flags as a plain snapshot object (read once per construction
// or command invocation, never cached across processes).
/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {Record<RunFeatureKey, boolean>}
 */
export function runFeatureStates(env = process.env) {
  return {
    sync: runFeatureEnabled('sync', env),
    autosync: runFeatureEnabled('autosync', env),
    a2a: runFeatureEnabled('a2a', env),
    memory: runFeatureEnabled('memory', env),
    selfEdit: runFeatureEnabled('selfEdit', env),
    snapshots: runFeatureEnabled('snapshots', env),
    scheduler: runFeatureEnabled('scheduler', env),
    variants: runFeatureEnabled('variants', env),
    budgets: runFeatureEnabled('budgets', env),
  };
}

/**
 * @param {RunFeatureKey} key
 * @param {Record<string, string | undefined>} [env]
 * @returns {void}
 */
export function assertRunFeatureEnabled(key, env = process.env) {
  if (!runFeatureEnabled(key, env)) {
    const name = RUN_FEATURE_FLAGS[key];
    throw Object.assign(
      new Error(`${name} is not enabled; this run feature is off by default. Set ${name}=1 to enable it.`),
      { code: 'E_POLICY' },
    );
  }
}

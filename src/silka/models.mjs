// Model catalogue per agent, read from each provider (nothing handwritten).
//   cursor → `cursor-agent --list-models` (lines "id - Name")
//   opencode → `opencode models` (lines "provider/model"), names from `opencode api model.list` (v2)
//   codex → ~ /.codex/models_cache.json (no list command)
// It is saved in ~ /.config/silka/models.json with 6 h TTL. The models that fail with
// "unsupported" are remembered as not available for your account.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withFileLock, writeAtomic } from './lock.mjs';
import { silkaConfigDir } from './paths.mjs';

export const MODELS_TTL_MS = 6 * 60 * 60 * 1000;
const IS_WIN = process.platform === 'win32';

const cacheFile = () => path.join(silkaConfigDir(), 'models.json');
const unavailableFile = () => path.join(silkaConfigDir(), 'models-unavailable.json');
const recentFile = () => path.join(silkaConfigDir(), 'recent-models.json');
/**
 * @typedef {{ agent: string, id: string, name: string, provider: string, free: boolean, default: boolean, note?: string, available?: boolean }} ModelEntry
 * @typedef {{ at?: string, models?: ModelEntry[], error?: string, [key: string]: unknown }} CatalogEntry
 * @typedef {Record<string, CatalogEntry>} CatalogCache
 * @typedef {{ agent: string, error: string, total: number, models: Array<ModelEntry & { available: boolean }> }} ModelCatalogResult
 * @typedef {{ id: string, name?: string, provider?: string, available?: boolean, [key: string]: unknown }} PickerModel
 * @typedef {{ id: string, name?: string, provider?: string, available?: boolean, isDefault?: boolean, isRecent?: boolean, [key: string]: unknown }} PickerItemResult
 */

/** @param {string} name @returns {string} */
const modelsLock = (name) => path.join(silkaConfigDir(), `${name}.lock`);

/**
 * @template F
 * @param {string} file
 * @param {F} fallback
 * @returns {unknown}
 */
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

// ---- model catalog parsers ---------------------------------------------------
/** @param {unknown} text @returns {ModelEntry[]} */
export function parseCursorModels(text) {
  /** @type {ModelEntry[]} */
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.replace(/[​-‍﻿]/g, '').trim();
    const m = /^([A-Za-z0-9][\w.:/-]*)\s+-\s+(.+)$/.exec(line);
    if (!m) continue;
    const name = /** @type {string} */ (m[2]).trim();
    const id = /** @type {string} */ (m[1]);
    out.push({
      agent: 'cursor',
      id,
      name: name.replace(/\s*\((default|current)\)\s*/gi, ' ').replace(/\s+/g, ' ').trim(),
      provider: providerOf(id),
      default: /\(default\)/i.test(name),
      free: false,
    });
  }
  return out;
}

/** @param {unknown} text @returns {ModelEntry[]} */
export function parseOpencodeModels(text) {
  /** @type {ModelEntry[]} */
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const id = raw.trim();
    if (!/^[\w.-]+\/\S+$/.test(id)) continue;
    const provider = /** @type {string} */ (id.split('/')[0]);
    out.push({
      agent: 'opencode',
      id,
      name: id.slice(provider.length + 1),
      provider,
      free: /(^|[-:/])free($|[-:])/i.test(id),
      default: false,
    });
  }
  return out;
}

/**
 * OpenCode can put a newer model behind an id that already exists, so only the name tells which one runs.
 * @param {readonly ModelEntry[]} models @param {unknown} text output of `opencode api model.list` @returns {ModelEntry[]}
 */
export function nameOpencodeModels(models, text) {
  /** @type {Array<{ id?: string, providerID?: string, name?: string }>} */
  let listed = [];
  try { listed = JSON.parse(String(text)).data ?? []; } catch { /* the ids are enough to choose a model */ }
  const names = new Map(listed.map((m) => [`${m.providerID}/${m.id}`, m.name]));
  return models.map((m) => ({ ...m, name: names.get(m.id) || m.name }));
}

/** @typedef {{ slug?: string, visibility?: string, priority?: number, display_name?: string, description?: unknown, [key: string]: unknown }} CodexCacheEntry */

/** @param {unknown} json @returns {ModelEntry[]} */
export function parseCodexCache(json) {
  const cache = /** @type {{ models?: CodexCacheEntry[] }} */ (json ?? {});
  const list = Array.isArray(cache.models) ? cache.models : [];
  return list
    .filter((m) => m?.slug && m.visibility !== 'hide')
    .sort((a, b) => (a.priority ?? 99) - (b.priority ?? 99))
    .map((m) => ({
      agent: 'codex',
      id: /** @type {string} */ (m.slug),
      name: /** @type {string} */ (m.display_name || m.slug),
      provider: 'openai',
      free: false,
      default: false,
      note: /** @type {string} */ (String(m.description || '').split(/[.\n]/)[0]).slice(0, 60),
    }));
}

/** @param {unknown} id @returns {string} */
function providerOf(id) {
  const s = String(id).toLowerCase();
  if (/claude|sonnet|opus|haiku|fable/.test(s)) return 'anthropic';
  if (/gpt|codex|^o\d/.test(s)) return 'openai';
  if (/gemini/.test(s)) return 'google';
  if (/grok/.test(s)) return 'xai';
  if (/composer|cursor|auto/.test(s)) return 'cursor';
  return 'otros';
}

// ---- reading of each ----------------------------------------------------- CLI
/**
 * @param {string} cmd @param {readonly string[]} args @param {number} [timeout]
 * @returns {Promise<{ ok: boolean, stdout: string, error: string }>}
 */
function runCli(cmd, args, timeout = 30_000) {
  return new Promise((resolve) => {
    // shell in Windows: Npm CLIs are .cmd; the args here are fixed, without user text.
    execFile(cmd, args, { timeout, windowsHide: true, shell: IS_WIN, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ ok: !error, stdout: String(stdout || ''), error: error ? /** @type {string} */ (String(stderr || error.message).trim().split('\n')[0]) : '' });
    });
  });
}

/** @param {ModelEntry[]} models @returns {Promise<ModelEntry[]>} */
async function withOpencodeNames(models) {
  // OpenCode 1 has no `api` command: it would take the word as a folder and open its interface.
  if (!models.length || !/^(?:opencode )?v?[2-9]\./.test((await runCli('opencode', ['--version'])).stdout.trim())) return models;
  // Its service answers with an empty list while it is still loading the catalogue.
  for (let attempt = 0; attempt < 5; attempt++) {
    const r = await runCli('opencode', ['api', 'model.list'], 10_000);
    if (!r.ok) break;
    const named = nameOpencodeModels(models, r.stdout);
    if (named.some((m, i) => m.name !== models[i]?.name)) return named;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return models;
}

/** @type {Record<string, () => Promise<{ models: ModelEntry[], error: string }>>} */
const SOURCES = {
  async cursor() {
    const r = await runCli('cursor-agent', ['--list-models']);
    const models = parseCursorModels(r.stdout);
    return { models, error: models.length ? '' : (r.error || 'cursor-agent returned no models') };
  },
  async opencode() {
    const r = await runCli('opencode', ['models'], 60_000);
    const models = await withOpencodeNames(parseOpencodeModels(r.stdout));
    return { models, error: models.length ? '' : (r.error || 'opencode returned no models') };
  },
  async codex() {
    const file = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'models_cache.json');
    const json = readJson(file, null);
    const models = parseCodexCache(json);
    return { models, error: models.length ? '' : `I didn't find ${file} (run Codex once to create it)` };
  },
};

// ---- cache -------------------------------------------------------------------
/** @returns {CatalogCache} */
export function readCatalogCache() {
  const raw = /** @type {CatalogCache} */ (readJson(cacheFile(), {}));
  return raw && typeof raw === 'object' ? raw : {};
}

/** @param {CatalogEntry | null | undefined} entry @param {number} [now] @returns {boolean} */
function fresh(entry, now = Date.now()) {
  return Boolean(entry) && Date.parse(/** @type {string} */ (entry?.at)) > now - MODELS_TTL_MS;
}

/**
 * Catalogue of an agent. Use the cache if fresh; `refresh` forces to read the CLI.
 * @param {string} agent @param {{ refresh?: boolean, all?: boolean }} [options]
 * @returns {Promise<ModelCatalogResult>}
 */
export async function loadModels(agent, { refresh = false, all = false } = {}) {
  const cache = readCatalogCache();
  if (!refresh && fresh(cache[agent])) return decorate(agent, /** @type {ModelEntry[]} */ (cache[/** @type {string} */ (agent)]?.models), /** @type {CatalogEntry} */ (cache[agent]).error, { all });
  const source = SOURCES[agent];
  if (!source) return decorate(agent, [], `I can't read the ${agent} catalog`);
  const { models, error } = await source();
  // If the CLI fails, but there was an old list, the old one stays.
  const keep = models.length ? models : (cache[agent]?.models || []);
  const next = { ...readCatalogCache(), [agent]: { at: new Date().toISOString(), models: keep, error } };
  try {
    withFileLock(modelsLock('models-cache'), () => {
      writeAtomic(cacheFile(), `${JSON.stringify(next)}\n`);
    });
  } catch { /* cache is optional */ }
  return decorate(agent, keep, error, { all });
}

/**
 * What's in cache, without waiting for any CLI (to paint instantly).
 * @param {string} agent @returns {ModelCatalogResult}
 */
export function cachedModels(agent) {
  const entry = readCatalogCache()[agent];
  return decorate(agent, entry?.models || [], entry?.error || '');
}

// ---- filters by agent ------------------------------------------------------
// ~/.config/silka/model-filters.json: { "cursor": ["grok-4\\.7", ...], "opencode": ["-free"] }
// Each pattern is a regex (without distinguishing capital letters) over the id. Empty = all.
const filtersFile = () => path.join(silkaConfigDir(), 'model-filters.json');

/** @returns {Record<string, string[]>} */
export function modelFilters() {
  const raw = /** @type {Record<string, string[]>} */ (readJson(filtersFile(), {}));
  return raw && typeof raw === 'object' ? raw : {};
}

/** @param {string} agent @param {string[]} patterns @returns {string[]} */
export function setModelFilter(agent, patterns) {
  const all = modelFilters();
  if (patterns?.length) all[agent] = patterns;
  else delete all[agent];
  withFileLock(modelsLock('model-filters'), () => {
    writeAtomic(filtersFile(), `${JSON.stringify(all, null, 2)}\n`);
  });
  return all[agent] || [];
}

/**
 * @template T
 * @param {readonly T[]} models
 * @param {unknown} patterns
 * @returns {T[]}
 */
export function applyFilter(models, patterns) {
  if (!Array.isArray(patterns) || !patterns.length) return /** @type {T[]} */ (models);
  const list = /** @type {unknown[]} */ (patterns);
  const res = list.map((p) => { try { return new RegExp(/** @type {string} */ (p), 'i'); } catch { return null; } }).filter((re) => re !== null);
  return models.filter((m) => res.some((re) => re.test(/** @type {{ id: string }} */ (m).id)));
}

/**
 * @param {string} agent @param {readonly ModelEntry[]} models @param {string | undefined} error
 * @param {{ all?: boolean }} [options] @returns {ModelCatalogResult}
 */
function decorate(agent, models, error, { all = false } = {}) {
  const bad = unavailableModels()[agent] || {};
  const shown = all ? models : applyFilter(models, modelFilters()[agent]);
  return {
    agent,
    error: error || '',
    total: models.length,
    models: shown.map((m) => ({ ...m, available: !bad[m.id], note: bad[m.id] ? 'not available with your account' : m.note })),
  };
}

// ---- no disponibles y recientes ---------------------------------------------
/** @returns {Record<string, Record<string, string>>} */
export function unavailableModels() {
  return /** @type {Record<string, Record<string, string>>} */ (readJson(unavailableFile(), {})) || {};
}

const UNSUPPORTED = /not supported|unsupported|model_not_found|no existe|not found|invalid model|unknown model|does not exist/i;

/**
 * If a mistake says that the model is not for this account, we remember.
 * @param {string} agent @param {string} model @param {unknown} errorText @returns {boolean}
 */
export function noteModelError(agent, model, errorText) {
  if (!agent || !model || !UNSUPPORTED.test(String(errorText || ''))) return false;
  try {
    withFileLock(modelsLock('models-unavailable'), () => {
      const table = /** @type {Record<string, Record<string, string>>} */ (readJson(unavailableFile(), {})) || {};
      table[agent] = { ...(table[agent] || {}), [model]: new Date().toISOString() };
      writeAtomic(unavailableFile(), `${JSON.stringify(table, null, 2)}\n`);
    });
  } catch {
    return false;
  }
  return true;
}

/** @param {string} agent @returns {string[]} */
export function recentModels(agent) {
  const all = /** @type {Record<string, string[]>} */ (readJson(recentFile(), {})) || {};
  return Array.isArray(all[agent]) ? all[agent] : [];
}

/** @param {string} agent @param {string} model @returns {void} */
export function rememberRecentModel(agent, model) {
  if (!agent || !model) return;
  try {
    withFileLock(modelsLock('recent-models'), () => {
      const table = /** @type {Record<string, string[]>} */ (readJson(recentFile(), {})) || {};
      table[agent] = [model, ...(table[agent] || []).filter((m) => m !== model)].slice(0, 5);
      writeAtomic(recentFile(), `${JSON.stringify(table, null, 2)}\n`);
    });
  } catch { /* opcional */ }
}

// ---- search ----------------------------------------------------------------
/**
 * Diffuse score: subsequent consultation in id + name; prefix and contiguity premium.
 * @param {unknown} query @param {unknown} text @returns {number}
 */
export function fuzzyScore(query, text) {
  const q = String(query || '').toLowerCase().replace(/\s+/g, '');
  const t = String(text || '').toLowerCase();
  if (!q) return 1;
  let ti = 0; let score = 0; let run = 0; let first = -1;
  for (const ch of q) {
    const at = t.indexOf(ch, ti);
    if (at < 0) return 0;
    if (first < 0) first = at;
    run = at === ti ? run + 1 : 0;
    score += 1 + run * 2;
    ti = at + 1;
  }
  if (t.includes(q)) score += 10;
  if (first === 0) score += 5;
  return score - Math.min(first, 20) * 0.1;
}

/**
 * List for the selector: by default and recent first; then by provider.
 * The unavailable go to the end. With consultation, order by score.
 */
/**
 * List for the selector: by default and recent first; then by provider.
 * The unavailable go to the end. With consultation, order by score.
 * @param {{ models?: readonly PickerModel[] | null, [key: string]: unknown } | null | undefined} catalog
 * @param {{ query?: unknown, defaultModel?: string, recents?: readonly string[] }} [options]
 * @returns {PickerItemResult[]}
 */
export function pickerItems(catalog, { query = '', defaultModel = '', recents = [] } = {}) {
  const models = catalog?.models || [];
  /** @type {Map<string, PickerModel>} */
  const byId = new Map(models.map((m) => [m.id, m]));
  /** @param {PickerModel} m @param {Record<string, unknown>} [extra] @returns {PickerItemResult} */
  const tag = (m, extra) => ({ ...m, isDefault: m.id === defaultModel, isRecent: recents.includes(m.id), ...extra });
  if (String(query).trim()) {
    return models
      .map((m) => ({ m, s: fuzzyScore(query, `${m.id} ${m.name} ${m.provider}`) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => (Number(b.m.available) - Number(a.m.available)) || (b.s - a.s))
      .map((x) => tag(x.m));
  }
  const top = [defaultModel, ...recents].filter((id, i, all) => id && all.indexOf(id) === i && byId.has(id));
  const rest = models.filter((m) => !top.includes(m.id))
    .sort((a, b) => (Number(b.available) - Number(a.available)) || /** @type {string} */ (a.provider).localeCompare(/** @type {string} */ (b.provider)));
  return [...top.map((id) => tag(/** @type {PickerModel} */ (byId.get(id)))), ...rest.map((m) => tag(m))];
}

/**
 * Write the default model of an agent in agent-rack.config.json.
 * @param {string} configPath @param {string} agent @param {string | undefined} model
 * @returns {{ model?: string, [key: string]: unknown }}
 */
export function setDefaultModel(configPath, agent, model) {
  const config = /** @type {{ agents?: Record<string, { model?: string, [key: string]: unknown }> }} */ (JSON.parse(fs.readFileSync(configPath, 'utf8')));
  const agentConfig = config.agents?.[agent];
  if (!agentConfig) throw new Error(`Agent ${agent} is not in the config.`);
  if (model) agentConfig.model = model;
  else delete agentConfig.model;
  writeAtomic(configPath, `${JSON.stringify(config, null, 2)}\n`);
  return agentConfig;
}

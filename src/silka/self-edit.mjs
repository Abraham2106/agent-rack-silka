// Self-edit surfaces (§7.5 smallest honest slice): the ALLOWLIST of config
// targets an agent may propose patching about its OWN prompts/tools/harness
// config — never Silka source, never the evals/gates grading code, never this
// module. A target is allowlisted only when a real consumer reads it today:
//
// - prompt.resultFormat  -> taskEnvelope()/followUpEnvelope()
//   (task-envelope.mjs, consumed by delegation.mjs dispatch/send). The
//   applied value is a recorded override in the persistent-runs config
//   store (selfEditConfig); the envelope builders read it via their
//   {resultFormat} option (delegation's resultFormatFor resolver).
// - routing.<role>.<size>.models|agent -> .silka/routing.json, consumed by
//   loadRouting()/resolveRouting() (routing.mjs; delegation-bridge
//   selectAgent, tasks/manager, review/auto). Roles/sizes are routing.mjs's.
// - automaticMemory -> silka.json recipe key, consumed by
//   automaticMemoryEnabled() (tasks/recipe.mjs; state.mjs decisions filter,
//   tasks/manager memory injection/failure notes).
//
// Kinds without a real surface today are NOT invented: there is no generic
// tool-config registry in the codebase beyond routing, so 'tool-config' is
// exactly the routing targets above.
//
// Hard boundary (§7.5): targets naming evals/**, the perf-compare gate, the
// grading runner, persistent-runs.mjs or this self-edit module fail with
// E_POLICY at proposal time, before any write. Unknown targets fail E_INPUT.
import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from './redact.mjs';
import { ROLES, SIZES, loadRouting, routingFile } from './routing.mjs';
import { readRecipe, RECIPE_FILE } from './tasks/recipe.mjs';

const fail = (code, message) => Object.assign(new Error(message), { code });
const modelPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const agentPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const routingTarget = /^routing\.([a-z]+)\.([a-z]+)\.(models|agent)$/;

export const SELF_EDIT_KINDS = Object.freeze(['prompt', 'tool-config', 'harness-config']);
export const PROMPT_RESULT_FORMAT_TARGET = 'prompt.resultFormat';
export const AUTOMATIC_MEMORY_TARGET = 'automaticMemory';
export const SELF_EDIT_VALUE_MAX_BYTES = 4096;
export const SELF_EDIT_PROMPT_MAX_CHARS = 4000;
export const SELF_EDIT_RATIONALE_MAX_CHARS = 512;
export const SELF_EDIT_DEFAULT_EPSILON = 0.05;
export const SELF_EDIT_DEFAULT_MIN_SCORE = 0.9;

export function isForbiddenSelfEditTarget(target) {
  if (typeof target !== 'string') return false;
  const norm = target.toLowerCase().replaceAll('\\', '/');
  return /(^|\/)evals(\/|$)/.test(norm)
    || norm.includes('persistent-runs')
    || norm.includes('self-edit')
    || norm.includes('selfedit')
    || /(^|\/)runner(\.|$)/.test(norm)
    || norm.includes('compare')
    || norm.includes('gate')
    || norm.includes('threshold');
}

/** Resolve a bare target to its surface definition (kind inferred). Throws E_POLICY/E_INPUT. */
export function selfEditDefForTarget(target) {
  if (typeof target !== 'string' || !target.trim()) throw fail('E_INPUT', 'Invalid self-edit target.');
  if (isForbiddenSelfEditTarget(target)) {
    throw fail('E_POLICY', 'Self-edits cannot target evals, gates, grading code, or the self-edit module.');
  }
  if (target === PROMPT_RESULT_FORMAT_TARGET) return { kind: 'prompt', target, surface: 'prompt' };
  if (target === AUTOMATIC_MEMORY_TARGET) return { kind: 'harness-config', target, surface: 'recipe', field: 'automaticMemory' };
  const match = routingTarget.exec(target);
  if (match) {
    const [, role, size, field] = match;
    if (!ROLES.includes(role) || !SIZES.includes(size)) throw fail('E_INPUT', 'Unknown routing role or size in self-edit target.');
    return { kind: 'tool-config', target, surface: 'routing', role, size, field };
  }
  throw fail('E_INPUT', 'Unknown self-edit target.');
}

/** Resolve (kind, target) to a surface definition. Throws E_POLICY/E_INPUT. */
export function parseSelfEditTarget(kind, target) {
  if (typeof kind !== 'string') throw fail('E_INPUT', 'Invalid self-edit kind.');
  const def = selfEditDefForTarget(target);
  if (!SELF_EDIT_KINDS.includes(kind) || def.kind !== kind) throw fail('E_INPUT', 'Self-edit kind does not match the target surface.');
  return def;
}

/** Validate + normalize a patch value for a surface. Throws E_INPUT. */
export function validateSelfEditValue(def, value) {
  if (def.surface === 'prompt') {
    if (typeof value !== 'string') throw fail('E_INPUT', 'The prompt patch value must be a string.');
    const clean = value.trim();
    if (!clean || clean.length > SELF_EDIT_PROMPT_MAX_CHARS
        || /[\u0000-\u0008\u000b-\u001f\u007f]/.test(clean)
        || redactSecrets(clean) !== clean) {
      throw fail('E_INPUT', 'The prompt patch is empty, oversized, or contains a possible credential.');
    }
    return clean;
  }
  if (def.surface === 'routing' && def.field === 'models') {
    if (!Array.isArray(value) || value.length < 1 || value.length > 8
        || value.some((m) => typeof m !== 'string' || !modelPattern.test(m))
        || new Set(value).size !== value.length) {
      throw fail('E_INPUT', 'Routing models must be 1..8 unique model names.');
    }
    return [...value];
  }
  if (def.surface === 'routing' && def.field === 'agent') {
    if (typeof value !== 'string' || !agentPattern.test(value)) throw fail('E_INPUT', 'Routing agent must be an agent id.');
    return value;
  }
  if (def.surface === 'recipe') {
    if (typeof value !== 'boolean') throw fail('E_INPUT', 'automaticMemory must be true or false.');
    return value;
  }
  throw fail('E_INPUT', 'Unknown self-edit surface.');
}

export function validateSelfEditRationale(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > SELF_EDIT_RATIONALE_MAX_CHARS) {
    throw fail('E_INPUT', 'The self-edit rationale is missing or oversized.');
  }
  return redactSecrets(value.trim().replace(/\s+/g, ' '));
}

export const cloneSelfEditValue = (value) => (value === null || value === undefined
  ? null : JSON.parse(JSON.stringify(value)));

/** Current routing leaf for a target: {value|null, absent}. Invalid file -> E_STATE. */
export function readRoutingLeaf(workspace, def) {
  let routing;
  try {
    routing = loadRouting(workspace);
  } catch {
    throw fail('E_STATE', 'The workspace routing table is invalid.');
  }
  const leaf = routing.rules?.[def.role]?.[def.size]?.[def.field];
  return leaf === undefined
    ? { value: null, absent: true }
    : { value: cloneSelfEditValue(leaf), absent: false };
}

/** Set (or, with null, remove) a routing leaf in .silka/routing.json. */
export function writeRoutingLeaf(workspace, def, value) {
  let routing;
  try {
    routing = loadRouting(workspace);
  } catch {
    throw fail('E_STATE', 'The workspace routing table is invalid.');
  }
  const rules = cloneSelfEditValue(routing.rules ?? {});
  if (value === null) {
    const bySize = rules[def.role];
    if (bySize?.[def.size]) {
      delete bySize[def.size][def.field];
      if (!Object.keys(bySize[def.size]).length) delete bySize[def.size];
      if (!Object.keys(bySize).length) delete rules[def.role];
    }
  } else {
    rules[def.role] ??= {};
    rules[def.role][def.size] ??= { models: [] };
    rules[def.role][def.size][def.field] = cloneSelfEditValue(value);
  }
  const file = routingFile(workspace);
  if (!Object.keys(rules).length) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ version: 1, rules }, null, 2) + '\n', 'utf8');
}

/** Effective automaticMemory + whether the raw key is absent. Invalid recipe -> E_STATE. */
export function readAutomaticMemory(workspace) {
  const { present, recipe, errors, file } = readRecipe(workspace);
  if (errors?.length) throw fail('E_STATE', 'The workspace recipe is invalid.');
  let absent = true;
  if (present) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      absent = !(raw && typeof raw === 'object' && Object.hasOwn(raw, 'automaticMemory'));
    } catch {
      throw fail('E_STATE', 'The workspace recipe is invalid.');
    }
  }
  return { value: present && recipe ? recipe.automaticMemory === true : true, absent };
}

/** Set (or, with absent=true, remove) the automaticMemory silka.json key. */
export function writeAutomaticMemory(workspace, value, absent) {
  const file = path.join(path.resolve(workspace), RECIPE_FILE);
  let raw = {};
  if (fs.existsSync(file)) {
    const { errors } = readRecipe(workspace);
    if (errors?.length) throw fail('E_STATE', 'The workspace recipe is invalid.');
    try {
      raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      throw fail('E_STATE', 'The workspace recipe is invalid.');
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw fail('E_STATE', 'The workspace recipe is invalid.');
  }
  if (absent) delete raw.automaticMemory;
  else raw.automaticMemory = value;
  if (!Object.keys(raw).length) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(raw, null, 2) + '\n', 'utf8');
}

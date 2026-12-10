// Agent templates (MISSION §7.15 smallest honest slice): a declarative
// `silka-template.json` bundles an existing silka.json recipe, an existing
// routing.json table, and role-skill files under `.silka/skills/`. A local
// directory is the registry (no server): publish stamps sha256 hashes into a
// manifest, install verifies every hash before writing anything. Templates
// are data only — installation writes files and never executes template
// content; a recipe's setup commands run later only through the existing
// workspace flow, exactly as a hand-written silka.json would.
//
// Hash canonicalization: sha256 over canonical JSON (object keys sorted
// recursively, arrays in authored order, UTF-8) for the template, and over
// raw bytes for each skill file. The manifest is the integrity authority;
// signatures are a hook (see installTemplate `verifySignature`) because no
// operator key material exists in this slice.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { validateRecipe } from './tasks/recipe.mjs';
import { parseRouting } from './routing.mjs';
import { SKILL_ROLES, validateSkill } from './skills.mjs';

export const TEMPLATE_FILE = 'silka-template.json';
export const MAX_TEMPLATE_BYTES = 64 * 1024;
export const MAX_SKILL_BYTES = 64 * 1024;
export const MAX_TEMPLATE_SKILLS = 32;
export const TEMPLATE_AGENTS = Object.freeze(['codex', 'opencode', 'cursor']);

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SKILL_PREFIX = '.silka/skills/';
const TOP_KEYS = new Set(['schema', 'name', 'version', 'description', 'recipe', 'skills', 'routing', 'requires']);

const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code }, extra);
const input = (message) => fail('E_INPUT', message);
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const clone = (value) => JSON.parse(JSON.stringify(value));

/** Deterministic JSON: keys sorted recursively; arrays keep authored order. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  const parts = [];
  for (const key of Object.keys(value).sort()) {
    if (value[key] === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${canonicalJson(value[key])}`);
  }
  return `{${parts.join(',')}}`;
}

/** Parse a semver-ish version `X.Y.Z[-prerelease]`; return null when malformed. */
export function parseVersion(version) {
  if (typeof version !== 'string') return null;
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(version);
  if (!match) return null;
  const pre = match[4] ? match[4].split('.') : null;
  if (pre && pre.some((seg) => seg === '')) return null;
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre };
}

/**
 * Ordering rule for "latest": numeric core segments compare numerically
 * (1.10.0 > 1.2.0); a release outranks its prereleases (1.0.0 > 1.0.0-alpha);
 * prerelease segments compare numerically when both are numeric (numeric
 * sorts below alphanumeric), then lexically; a shorter prefix sorts first.
 */
export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) throw input(`Invalid template version: ${a} / ${b}.`);
  for (let i = 0; i < 3; i += 1) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i] - pb.core[i];
  }
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i += 1) {
    if (pa.pre[i] === undefined) return -1;
    if (pb.pre[i] === undefined) return 1;
    const na = /^\d+$/.test(pa.pre[i]) ? Number(pa.pre[i]) : null;
    const nb = /^\d+$/.test(pb.pre[i]) ? Number(pb.pre[i]) : null;
    if (na !== null && nb !== null) { if (na !== nb) return na - nb; continue; }
    if (na !== null) return -1;
    if (nb !== null) return 1;
    if (pa.pre[i] !== pb.pre[i]) return pa.pre[i] < pb.pre[i] ? -1 : 1;
  }
  return 0;
}

function assertName(name, field = 'name') {
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    throw input(`Template ${field} must match ${NAME_RE} (got ${JSON.stringify(name)}).`);
  }
}

/** Validate a target-relative skill path; return its role dir and file name. */
export function parseSkillPath(refPath) {
  const bad = () => { throw input(`Invalid skill path: ${JSON.stringify(refPath)} (expected ${SKILL_PREFIX}<role>/<name>.md).`); };
  if (typeof refPath !== 'string' || !refPath || refPath.length > 200) bad();
  if (refPath.includes('\\') || refPath.includes('\0')) bad();
  if (!refPath.startsWith(SKILL_PREFIX)) bad();
  const segments = refPath.slice(SKILL_PREFIX.length).split('/');
  if (segments.length !== 2) bad();
  const [role, fileName] = segments;
  if (!SKILL_ROLES.includes(role)) bad();
  const stem = fileName.replace(/\.md$/i, '');
  if (!/\.md$/i.test(fileName) || !/^[\w][\w.-]*$/.test(stem) || stem.includes('..')) bad();
  return { role, fileName };
}

function validateSkillRef(ref) {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) throw input('Template skills entries must be objects.');
  for (const key of Object.keys(ref)) {
    if (key !== 'path' && key !== 'sha256') throw input(`Template skill ref: unknown key "${key}".`);
  }
  parseSkillPath(ref.path);
  if (ref.sha256 !== undefined && (typeof ref.sha256 !== 'string' || !SHA256_RE.test(ref.sha256))) {
    throw input(`Template skill ${ref.path}: sha256 must be 64 lowercase hex chars.`);
  }
  return clone(ref);
}

function validateRequires(requires) {
  if (!requires || typeof requires !== 'object' || Array.isArray(requires)) throw input('Template requires must be an object.');
  for (const key of Object.keys(requires)) {
    if (key !== 'engines' && key !== 'agents') throw input(`Template requires: unknown key "${key}".`);
  }
  if (requires.engines !== undefined) {
    const engines = requires.engines;
    if (!engines || typeof engines !== 'object' || Array.isArray(engines)) throw input('Template requires.engines must be an object.');
    for (const key of Object.keys(engines)) {
      if (key !== 'node') throw input(`Template requires.engines: unknown key "${key}".`);
    }
    if (typeof engines.node !== 'string' || !/^[><=~^]*\d+(?:\.\d+){0,2}$/.test(engines.node.trim()) || engines.node.length > 32) {
      throw input('Template requires.engines.node must be a simple range such as ">=20".');
    }
  }
  if (requires.agents !== undefined) {
    const agents = requires.agents;
    if (!Array.isArray(agents) || !agents.length || agents.length > TEMPLATE_AGENTS.length
      || agents.some((a) => !TEMPLATE_AGENTS.includes(a)) || new Set(agents).size !== agents.length) {
      throw input(`Template requires.agents must be a unique subset of ${TEMPLATE_AGENTS.join(', ')}.`);
    }
  }
  if (requires.engines === undefined && requires.agents === undefined) throw input('Template requires must declare engines and/or agents.');
  return clone(requires);
}

/**
 * Strictly validate a parsed silka-template.json. Recipe validation is reused
 * from tasks/recipe.mjs and routing validation from routing.mjs (not forked);
 * their errors surface here as E_INPUT. A skill ref's sha256 is optional in a
 * source template (publish stamps it) but must be valid hex when present.
 */
export function validateTemplate(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw input('silka-template.json must contain a JSON object.');
  for (const key of Object.keys(raw)) {
    if (!TOP_KEYS.has(key)) throw input(`Template: unknown top-level key "${key}".`);
  }
  if (raw.schema !== 1) throw input('Template schema must be 1.');
  assertName(raw.name);
  if (!parseVersion(raw.version)) throw input(`Template version must be X.Y.Z[-prerelease] (got ${JSON.stringify(raw.version)}).`);
  if (typeof raw.description !== 'string' || !raw.description.trim() || raw.description.length > 500) {
    throw input('Template description must be a non-empty string of at most 500 chars.');
  }

  const out = { schema: 1, name: raw.name, version: raw.version, description: raw.description.trim() };

  if (raw.recipe !== undefined) {
    const { errors } = validateRecipe(raw.recipe);
    if (errors.length) throw input(`Template recipe is invalid: ${errors.join('; ')}.`);
    out.recipe = clone(raw.recipe);
  }

  if (raw.routing !== undefined) {
    const routing = raw.routing;
    if (!routing || typeof routing !== 'object' || Array.isArray(routing)) throw input('Template routing must be an object.');
    for (const key of Object.keys(routing)) {
      if (key !== 'version' && key !== 'rules') throw input(`Template routing: unknown key "${key}".`);
    }
    if (routing.version !== undefined && routing.version !== 1) throw input('Template routing version must be 1.');
    if (!routing.rules || typeof routing.rules !== 'object' || Array.isArray(routing.rules)) {
      throw input('Template routing must carry a "rules" object.');
    }
    for (const bySize of Object.values(routing.rules)) {
      if (!bySize || typeof bySize !== 'object' || Array.isArray(bySize)) continue;
      for (const rule of Object.values(bySize)) {
        if (rule && typeof rule === 'object' && !Array.isArray(rule)) {
          for (const key of Object.keys(rule)) {
            if (key !== 'agent' && key !== 'models') throw input(`Template routing rule: unknown key "${key}".`);
          }
        }
      }
    }
    try {
      parseRouting(routing);
    } catch (err) {
      throw input(`Template routing is invalid: ${err?.message ?? String(err)}`);
    }
    out.routing = clone(routing);
  }

  if (raw.skills !== undefined) {
    if (!Array.isArray(raw.skills) || raw.skills.length > MAX_TEMPLATE_SKILLS) {
      throw input(`Template skills must be an array of at most ${MAX_TEMPLATE_SKILLS} refs.`);
    }
    out.skills = raw.skills.map(validateSkillRef);
    if (new Set(out.skills.map((s) => s.path)).size !== out.skills.length) throw input('Template skills: duplicate paths.');
  }

  if (raw.requires !== undefined) out.requires = validateRequires(raw.requires);

  if (Buffer.byteLength(canonicalJson(out), 'utf8') > MAX_TEMPLATE_BYTES) {
    throw input(`Template exceeds ${MAX_TEMPLATE_BYTES} bytes.`);
  }
  return out;
}

function nowIso(now) {
  const value = typeof now === 'function' ? now() : now;
  const parsed = value instanceof Date ? value.getTime()
    : typeof value === 'number' ? value
    : value !== undefined ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString();
}

function readJsonFile(file, { cap = MAX_TEMPLATE_BYTES, code = 'E_INPUT' } = {}) {
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch {
    throw fail('E_NOT_FOUND', `File not found: ${file}`);
  }
  if (bytes.length > cap) throw fail(code, `File exceeds ${cap} bytes: ${file}`);
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch (err) {
    throw fail(code, `Invalid JSON in ${file}: ${err.message}`);
  }
}

const hashMismatch = (message) => fail('E_HASH_MISMATCH', message);

/** Resolve `rel` (posix segments) under `root`, refusing escapes. */
function insideRoot(root, relPosix) {
  const resolved = path.resolve(root, ...relPosix.split('/'));
  const base = path.resolve(root);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) throw input(`Path escapes its directory: ${relPosix}`);
  return resolved;
}

function checkSkillContent(refPath, bytes) {
  const { role, fileName } = parseSkillPath(refPath);
  try {
    validateSkill({ dirRole: role, fileName, text: bytes.toString('utf8') });
  } catch (err) {
    throw input(`Skill ${refPath} is not a valid role skill: ${err.message}`);
  }
}

/**
 * Publish the template in `dir` (holding silka-template.json and any skill
 * files at their target-relative paths) into `registryDir/<name>/<version>/`
 * with template.json, skills/ and manifest.json. Everything is read and
 * hashed before the first write; republishing identical content is a no-op
 * result, different content under the same name+version is E_CONFLICT.
 * `options.actor` is the publisher recorded in the manifest (injected dep,
 * no identity system is invented; default null). `options.now` is injectable
 * for deterministic tests.
 */
export function publishTemplate(dir, registryDir, { actor = null, now } = {}) {
  if (typeof dir !== 'string' || !dir || typeof registryDir !== 'string' || !registryDir) {
    throw input('publishTemplate requires a template directory and a registry directory.');
  }
  if (actor !== null && (typeof actor !== 'string' || !actor.trim() || actor.length > 128)) {
    throw input('Template publisher actor must be a non-empty string of at most 128 chars.');
  }
  const sourceDir = path.resolve(dir);
  const raw = readJsonFile(path.join(sourceDir, TEMPLATE_FILE));
  const template = validateTemplate(raw);

  const skills = [];
  const stampedSkills = [];
  for (const ref of template.skills ?? []) {
    const file = insideRoot(sourceDir, ref.path);
    if (!fs.existsSync(file)) throw input(`Template skill is missing: ${ref.path}`);
    const bytes = fs.readFileSync(file);
    if (bytes.length > MAX_SKILL_BYTES) throw input(`Template skill exceeds ${MAX_SKILL_BYTES} bytes: ${ref.path}`);
    const digest = sha256(bytes);
    if (ref.sha256 && ref.sha256 !== digest) {
      throw input(`Template skill ${ref.path} does not match its declared sha256.`);
    }
    checkSkillContent(ref.path, bytes);
    skills.push({ path: ref.path, digest, bytes });
    stampedSkills.push({ path: ref.path, sha256: digest });
  }

  const stamped = { ...template };
  if (template.skills) stamped.skills = stampedSkills;
  const templateSha256 = sha256(canonicalJson(stamped));
  const manifest = {
    schema: 1,
    name: template.name,
    version: template.version,
    templateSha256,
    skills: Object.fromEntries(skills.map((s) => [s.path, s.digest])),
    publishedAt: nowIso(now),
    publisher: actor ? actor.trim() : null,
  };

  const destDir = insideRoot(path.resolve(registryDir), `${template.name}/${template.version}`);
  if (fs.existsSync(destDir)) {
    let existing = null;
    try { existing = JSON.parse(fs.readFileSync(path.join(destDir, 'manifest.json'), 'utf8')); } catch { existing = null; }
    const sameSkills = existing && canonicalJson(existing.skills ?? {}) === canonicalJson(manifest.skills);
    if (existing?.templateSha256 === templateSha256 && sameSkills) {
      return { name: template.name, version: template.version, dir: destDir, templateSha256, manifest: existing, alreadyPublished: true };
    }
    throw fail('E_CONFLICT', `Template ${template.name}@${template.version} is already published with different content.`);
  }

  const registryRoot = path.resolve(registryDir);
  fs.mkdirSync(registryRoot, { recursive: true });
  const staging = fs.mkdtempSync(path.join(registryRoot, '.publish-'));
  try {
    fs.writeFileSync(path.join(staging, 'template.json'), `${JSON.stringify(stamped, null, 2)}\n`);
    fs.writeFileSync(path.join(staging, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    for (const skill of skills) {
      const { role, fileName } = parseSkillPath(skill.path);
      const target = path.join(staging, 'skills', role, fileName);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, skill.bytes);
    }
    fs.mkdirSync(path.join(registryRoot, template.name), { recursive: true });
    if (fs.existsSync(destDir)) throw fail('E_CONFLICT', `Template ${template.name}@${template.version} is already published.`);
    fs.renameSync(staging, destDir);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  return { name: template.name, version: template.version, dir: destDir, templateSha256, manifest, alreadyPublished: false };
}

function registryVersions(registryDir, name) {
  const nameDir = path.join(path.resolve(registryDir), name);
  if (!fs.existsSync(nameDir)) throw fail('E_NOT_FOUND', `Template not found in registry: ${name}`);
  const versions = [];
  for (const entry of fs.readdirSync(nameDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !parseVersion(entry.name)) continue;
    if (fs.existsSync(path.join(nameDir, entry.name, 'manifest.json'))) versions.push(entry.name);
  }
  if (!versions.length) throw fail('E_NOT_FOUND', `Template not found in registry: ${name}`);
  return versions.sort(compareVersions);
}

/**
 * Install a published template into `targetDir`: recipe -> silka.json,
 * routing -> .silka/routing.json, skills -> their .silka/skills paths.
 * All manifest/template/skill hashes (and the optional signature hook) are
 * verified before any write; byte-identical files are skipped, differing
 * files refuse E_CONFLICT unless `force`. Signing hook: pass
 * `verifySignature(manifest, signature)` and optionally `signature` /
 * `requireSignature`; a verifier that is required but absent, a missing
 * signature when required, or a false verdict refuses with E_SIGNATURE.
 * No default verifier exists — hash integrity is enforced today, signatures
 * require operator keys (future work, no key store is invented here).
 */
export async function installTemplate(registryDir, name, version, targetDir, {
  force = false, verifySignature = null, signature = null, requireSignature = false,
} = {}) {
  assertName(name, 'name');
  if (typeof targetDir !== 'string' || !targetDir) throw input('installTemplate requires a target directory.');
  if (typeof registryDir !== 'string' || !registryDir) throw input('installTemplate requires a registry directory.');

  let chosen = version ?? null;
  if (chosen !== null && !parseVersion(chosen)) throw input(`Invalid template version: ${JSON.stringify(chosen)}.`);
  if (chosen === null) {
    const versions = registryVersions(registryDir, name);
    chosen = versions[versions.length - 1];
  }
  const entryDir = insideRoot(path.resolve(registryDir), `${name}/${chosen}`);
  const manifestFile = path.join(entryDir, 'manifest.json');
  if (!fs.existsSync(manifestFile)) throw fail('E_NOT_FOUND', `Template not found in registry: ${name}@${chosen}.`);
  const manifest = readJsonFile(manifestFile, { code: 'E_HASH_MISMATCH' });
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)
    || manifest.name !== name || manifest.version !== chosen
    || typeof manifest.templateSha256 !== 'string' || !SHA256_RE.test(manifest.templateSha256)
    || !manifest.skills || typeof manifest.skills !== 'object' || Array.isArray(manifest.skills)) {
    throw hashMismatch(`Registry manifest for ${name}@${chosen} is malformed or does not match its path.`);
  }

  const template = validateTemplate(readJsonFile(path.join(entryDir, 'template.json'), { code: 'E_HASH_MISMATCH' }));
  if (template.name !== name || template.version !== chosen) {
    throw hashMismatch(`Registry template identity does not match ${name}@${chosen}.`);
  }
  if (sha256(canonicalJson(template)) !== manifest.templateSha256) {
    throw hashMismatch(`Registry template for ${name}@${chosen} does not match its manifest sha256.`);
  }

  const plan = [];
  if (template.recipe) plan.push({ rel: 'silka.json', bytes: Buffer.from(`${JSON.stringify(template.recipe, null, 2)}\n`) });
  if (template.routing) plan.push({ rel: '.silka/routing.json', bytes: Buffer.from(`${JSON.stringify(template.routing, null, 2)}\n`) });

  const templateSkillPaths = new Set();
  for (const ref of template.skills ?? []) {
    templateSkillPaths.add(ref.path);
    const expected = manifest.skills[ref.path];
    if (!expected || !SHA256_RE.test(expected)) throw hashMismatch(`Registry manifest lacks a sha256 for skill ${ref.path}.`);
    if (ref.sha256 && ref.sha256 !== expected) throw hashMismatch(`Skill ${ref.path} sha256 disagrees between template and manifest.`);
    const { role, fileName } = parseSkillPath(ref.path);
    const stored = path.join(entryDir, 'skills', role, fileName);
    if (!fs.existsSync(stored)) throw hashMismatch(`Registry skill file is missing: ${ref.path}`);
    const bytes = fs.readFileSync(stored);
    if (bytes.length > MAX_SKILL_BYTES) throw hashMismatch(`Registry skill exceeds ${MAX_SKILL_BYTES} bytes: ${ref.path}`);
    if (sha256(bytes) !== expected) throw hashMismatch(`Registry skill ${ref.path} does not match its manifest sha256.`);
    checkSkillContent(ref.path, bytes);
    plan.push({ rel: ref.path, bytes });
  }
  for (const key of Object.keys(manifest.skills)) {
    parseSkillPath(key);
    if (!templateSkillPaths.has(key)) throw hashMismatch(`Registry manifest lists a skill the template does not declare: ${key}`);
  }

  if (requireSignature && typeof verifySignature !== 'function') {
    throw fail('E_SIGNATURE', 'A signature is required but no verifySignature hook was supplied.');
  }
  if (requireSignature && signature == null) {
    throw fail('E_SIGNATURE', 'A signature is required but none was supplied.');
  }
  if (verifySignature !== null && verifySignature !== undefined) {
    if (typeof verifySignature !== 'function') throw input('verifySignature must be a function.');
    let verdict;
    try {
      verdict = await verifySignature(manifest, signature);
    } catch (err) {
      throw fail('E_SIGNATURE', `Signature verification failed: ${err?.message ?? String(err)}`);
    }
    if (!verdict) throw fail('E_SIGNATURE', 'Signature verification refused this template.');
  }

  const targetRoot = path.resolve(targetDir);
  const writes = [];
  const skipped = [];
  for (const item of plan) {
    const dest = insideRoot(targetRoot, item.rel);
    if (fs.existsSync(dest)) {
      const stat = fs.statSync(dest);
      if (!stat.isFile()) throw fail('E_CONFLICT', `Target path is not a file: ${item.rel}`);
      if (fs.readFileSync(dest).equals(item.bytes)) { skipped.push(item.rel); continue; }
      if (!force) throw fail('E_CONFLICT', `Target file differs from the template (pass force to overwrite): ${item.rel}`);
    }
    writes.push({ ...item, dest });
  }
  for (const item of writes) {
    fs.mkdirSync(path.dirname(item.dest), { recursive: true });
    fs.writeFileSync(item.dest, item.bytes);
  }
  const written = writes.map((w) => w.rel);
  return {
    name, version: chosen, targetDir: targetRoot,
    installed: written.length > 0,
    alreadyInstalled: written.length === 0,
    written, skipped,
  };
}

/** List published templates (name/version sorted, versions numeric-ascending). */
export function listTemplates(registryDir) {
  if (typeof registryDir !== 'string' || !registryDir) throw input('listTemplates requires a registry directory.');
  const root = path.resolve(registryDir);
  if (!fs.existsSync(root)) return [];
  const out = [];
  for (const nameEntry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!nameEntry.isDirectory() || nameEntry.name.startsWith('.')) continue;
    const nameDir = path.join(root, nameEntry.name);
    for (const versionEntry of fs.readdirSync(nameDir, { withFileTypes: true })) {
      if (!versionEntry.isDirectory() || !parseVersion(versionEntry.name)) continue;
      const manifestFile = path.join(nameDir, versionEntry.name, 'manifest.json');
      if (!fs.existsSync(manifestFile)) continue;
      let manifest;
      try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); } catch { continue; }
      out.push({
        name: manifest.name ?? nameEntry.name,
        version: manifest.version ?? versionEntry.name,
        publisher: manifest.publisher ?? null,
        publishedAt: manifest.publishedAt ?? null,
        templateSha256: manifest.templateSha256 ?? null,
        skills: manifest.skills ?? {},
      });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name) || compareVersions(a.version, b.version));
}

function parseTemplateArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--force') flags.force = true;
    else if (arg === '--json') flags.json = true;
    else if (arg === '--registry' || arg === '--target' || arg === '--actor') {
      const value = argv[i + 1];
      if (!value) throw new Error(`Missing value for ${arg}.`);
      flags[arg.slice(2)] = value;
      i += 1;
    } else if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`);
    else positional.push(arg);
  }
  return { positional, flags };
}

const TEMPLATE_USAGE = 'Usage: silka template publish <dir> --registry <dir> [--actor <name>] | silka template install <name>[@<version>] --registry <dir> --target <dir> [--force] | silka template list --registry <dir> [--json]';

/** `silka template publish|install|list` — thin CLI over the library above. */
export async function templateCommand(argv, cwd = process.cwd()) {
  const [sub, ...rest] = argv;
  const { positional, flags } = parseTemplateArgs(rest);
  const resolveFromCwd = (value) => path.resolve(cwd, value);
  if (sub === 'publish') {
    if (positional.length !== 1 || !flags.registry) throw new Error(TEMPLATE_USAGE);
    const result = publishTemplate(resolveFromCwd(positional[0]), resolveFromCwd(flags.registry), { actor: flags.actor ?? null });
    console.log(JSON.stringify(result, null, 2));
    return result;
  }
  if (sub === 'install') {
    const at = positional[0]?.lastIndexOf('@') ?? -1;
    const name = at > 0 ? positional[0].slice(0, at) : positional[0];
    const version = at > 0 ? positional[0].slice(at + 1) : undefined;
    if (positional.length !== 1 || !name || !flags.registry || !flags.target) throw new Error(TEMPLATE_USAGE);
    const result = await installTemplate(resolveFromCwd(flags.registry), name, version, resolveFromCwd(flags.target), { force: Boolean(flags.force) });
    console.log(JSON.stringify(result, null, 2));
    return result;
  }
  if (sub === 'list') {
    if (positional.length || !flags.registry) throw new Error(TEMPLATE_USAGE);
    const result = listTemplates(resolveFromCwd(flags.registry));
    if (flags.json) console.log(JSON.stringify(result, null, 2));
    else if (!result.length) console.log('No templates in registry.');
    else for (const t of result) console.log(`${t.name}@${t.version} publisher=${t.publisher ?? '-'} publishedAt=${t.publishedAt ?? '-'}`);
    return result;
  }
  throw new Error(TEMPLATE_USAGE);
}

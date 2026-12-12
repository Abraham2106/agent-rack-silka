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
// raw bytes for each skill file. The manifest is the integrity authority.
// Operator Ed25519 signatures over that same canonical manifest (without its
// signature block) live in release-signing.mjs: publish can attach one, and
// install verifies it before hash checks whenever a signature is required or
// present. Unsigned manifests keep the hash-only behavior exactly as before.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { validateRecipe } from './tasks/recipe.mjs';
import { parseRouting } from './routing.mjs';
import { SKILL_ROLES, validateSkill } from './skills.mjs';
import {
  addKey,
  fingerprintOfPublicKey,
  generateKeypair,
  loadKeyring,
  publicKeyFromPrivate,
  signManifest,
  verifyManifestSignature,
} from './release-signing.mjs';
import { writeAtomic } from './lock.mjs';
import { canonicalJson } from './canonical-json.mjs';

/**
 * @typedef {Error & { code: string, [key: string]: unknown }} TemplateError
 * @typedef {{ core: [number, number, number], pre: string[] | null }} ParsedVersion
 * @typedef {{ path: string, sha256?: string }} SkillRef
 * @typedef {{ node: string, [key: string]: unknown }} TemplateEngines
 * @typedef {{ engines?: TemplateEngines, agents?: string[], [key: string]: unknown }} TemplateRequires
 * @typedef {{ version?: number, rules: Record<string, unknown>, [key: string]: unknown }} TemplateRouting
 * @typedef {{ schema: number, name: string, version: string, description: string, recipe?: unknown, routing?: TemplateRouting, skills?: SkillRef[], requires?: TemplateRequires }} Template
 * @typedef {{ schema?: unknown, name?: unknown, version?: unknown, description?: unknown, recipe?: unknown, routing?: unknown, skills?: unknown, requires?: unknown, [key: string]: unknown }} TemplateRaw
 * @typedef {{ alg: string, keyFingerprint: string, signature: string, [key: string]: unknown }} ManifestSignature
 * @typedef {{ schema: number, name: string, version: string, templateSha256: string, skills: Record<string, string>, publishedAt: string, publisher: string | null, signature?: ManifestSignature, [key: string]: unknown }} PublishManifest
 * @typedef {{ privateKeyPem: string, fingerprint?: string }} SigningKey
 * @typedef {{ fingerprint: string, publicKey: string, addedAt: string, revoked?: boolean }} KeyringEntry
 * @typedef {{ schema: number, keys: KeyringEntry[] }} Keyring
 * @typedef {{ cap?: number, code?: string }} ReadJsonOpts
 * @typedef {{ actor?: string | null, now?: unknown, signingKey?: SigningKey | null }} PublishOpts
 * @typedef {{ name: string, version: string, dir: string, templateSha256: string, manifest: PublishManifest, alreadyPublished: boolean }} PublishResult
 * @typedef {(manifest: PublishManifest, signature: unknown) => Promise<unknown> | unknown} VerifySignatureFn
 * @typedef {{ force?: boolean, verifySignature?: VerifySignatureFn | null, signature?: unknown, requireSignature?: boolean, keyring?: Keyring | null }} InstallOpts
 * @typedef {{ name: string, version: string, targetDir: string, installed: boolean, alreadyInstalled: boolean, written: string[], skipped: string[], signatureKeyFingerprint: string | null }} InstallResult
 * @typedef {{ name: string, version: string, publisher: string | null, publishedAt: string | null, templateSha256: string | null, skills: Record<string, string>, signedBy: string | null }} TemplateListEntry
 * @typedef {{ force?: boolean, json?: boolean, registry?: string, target?: string, actor?: string, out?: string, key?: string, keyring?: string, [key: string]: unknown }} TemplateFlags
 */

// Re-exported for existing callers/tests; the definition lives in the leaf
// canonical-json.mjs so release-signing.mjs need not import this module.
export { canonicalJson };

export const TEMPLATE_FILE = 'silka-template.json';
export const MAX_TEMPLATE_BYTES = 64 * 1024;
export const MAX_SKILL_BYTES = 64 * 1024;
export const MAX_TEMPLATE_SKILLS = 32;
export const TEMPLATE_AGENTS = Object.freeze(['codex', 'opencode', 'cursor']);

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const SKILL_PREFIX = '.silka/skills/';
const TOP_KEYS = new Set(['schema', 'name', 'version', 'description', 'recipe', 'skills', 'routing', 'requires']);

/** @type {(code: string, message: string, extra?: Record<string, unknown>) => TemplateError} */
const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code }, extra);
/** @type {(message: string) => TemplateError} */
const input = (message) => fail('E_INPUT', message);
/** @type {(data: string | Buffer) => string} */
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
/** @type {(value: unknown) => unknown} */
const clone = (value) => JSON.parse(JSON.stringify(value));

/**
 * Parse a semver-ish version `X.Y.Z[-prerelease]`; return null when malformed.
 * @param {unknown} version
 * @returns {ParsedVersion | null}
 */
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
/**
 * @param {unknown} a
 * @param {unknown} b
 * @returns {number}
 */
export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) throw input(`Invalid template version: ${a} / ${b}.`);
  for (let i = 0; i < 3; i += 1) {
    const coreA = pa.core[i] ?? 0;
    const coreB = pb.core[i] ?? 0;
    if (coreA !== coreB) return coreA - coreB;
  }
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i += 1) {
    const segA = pa.pre[i];
    const segB = pb.pre[i];
    if (segA === undefined) return -1;
    if (segB === undefined) return 1;
    const na = /^\d+$/.test(segA) ? Number(segA) : null;
    const nb = /^\d+$/.test(segB) ? Number(segB) : null;
    if (na !== null && nb !== null) { if (na !== nb) return na - nb; continue; }
    if (na !== null) return -1;
    if (nb !== null) return 1;
    if (segA !== segB) return segA < segB ? -1 : 1;
  }
  return 0;
}

/**
 * @param {unknown} name
 * @param {string} [field]
 * @returns {void}
 */
function assertName(name, field = 'name') {
  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    throw input(`Template ${field} must match ${NAME_RE} (got ${JSON.stringify(name)}).`);
  }
}

/**
 * Validate a target-relative skill path; return its role dir and file name.
 * @param {unknown} refPath
 * @returns {{ role: string, fileName: string }}
 */
export function parseSkillPath(refPath) {
  /** @type {() => never} */
  const bad = () => { throw input(`Invalid skill path: ${JSON.stringify(refPath)} (expected ${SKILL_PREFIX}<role>/<name>.md).`); };
  if (typeof refPath !== 'string' || !refPath || refPath.length > 200) bad();
  if (refPath.includes('\\') || refPath.includes('\0')) bad();
  if (!refPath.startsWith(SKILL_PREFIX)) bad();
  const segments = refPath.slice(SKILL_PREFIX.length).split('/');
  if (segments.length !== 2) bad();
  const role = /** @type {string} */ (segments[0]);
  const fileName = /** @type {string} */ (segments[1]);
  if (!SKILL_ROLES.includes(role)) bad();
  const stem = fileName.replace(/\.md$/i, '');
  if (!/\.md$/i.test(fileName) || !/^[\w][\w.-]*$/.test(stem) || stem.includes('..')) bad();
  return { role, fileName };
}

/**
 * @param {unknown} ref
 * @returns {SkillRef}
 */
function validateSkillRef(ref) {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) throw input('Template skills entries must be objects.');
  const skillRef = /** @type {SkillRef} */ (ref);
  for (const key of Object.keys(skillRef)) {
    if (key !== 'path' && key !== 'sha256') throw input(`Template skill ref: unknown key "${key}".`);
  }
  parseSkillPath(skillRef.path);
  if (skillRef.sha256 !== undefined && (typeof skillRef.sha256 !== 'string' || !SHA256_RE.test(skillRef.sha256))) {
    throw input(`Template skill ${skillRef.path}: sha256 must be 64 lowercase hex chars.`);
  }
  return /** @type {SkillRef} */ (clone(skillRef));
}

/**
 * @param {unknown} requires
 * @returns {TemplateRequires}
 */
function validateRequires(requires) {
  if (!requires || typeof requires !== 'object' || Array.isArray(requires)) throw input('Template requires must be an object.');
  const req = /** @type {{ engines?: unknown, agents?: unknown, [key: string]: unknown }} */ (requires);
  for (const key of Object.keys(req)) {
    if (key !== 'engines' && key !== 'agents') throw input(`Template requires: unknown key "${key}".`);
  }
  if (req.engines !== undefined) {
    const engines = /** @type {{ node?: unknown, [key: string]: unknown }} */ (req.engines);
    if (!engines || typeof engines !== 'object' || Array.isArray(engines)) throw input('Template requires.engines must be an object.');
    for (const key of Object.keys(engines)) {
      if (key !== 'node') throw input(`Template requires.engines: unknown key "${key}".`);
    }
    if (typeof engines.node !== 'string' || !/^[><=~^]*\d+(?:\.\d+){0,2}$/.test(engines.node.trim()) || engines.node.length > 32) {
      throw input('Template requires.engines.node must be a simple range such as ">=20".');
    }
  }
  if (req.agents !== undefined) {
    const agents = req.agents;
    const templateAgents = /** @type {string[]} */ (TEMPLATE_AGENTS);
    if (!Array.isArray(agents) || !agents.length || agents.length > TEMPLATE_AGENTS.length
      || agents.some((a) => !templateAgents.includes(/** @type {string} */ (a))) || new Set(agents).size !== agents.length) {
      throw input(`Template requires.agents must be a unique subset of ${TEMPLATE_AGENTS.join(', ')}.`);
    }
  }
  if (req.engines === undefined && req.agents === undefined) throw input('Template requires must declare engines and/or agents.');
  return /** @type {TemplateRequires} */ (clone(req));
}

/**
 * Strictly validate a parsed silka-template.json. Recipe validation is reused
 * from tasks/recipe.mjs and routing validation from routing.mjs (not forked);
 * their errors surface here as E_INPUT. A skill ref's sha256 is optional in a
 * source template (publish stamps it) but must be valid hex when present.
 * @param {unknown} raw
 * @returns {Template}
 */
export function validateTemplate(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw input('silka-template.json must contain a JSON object.');
  const rawTemplate = /** @type {TemplateRaw} */ (raw);
  for (const key of Object.keys(rawTemplate)) {
    if (!TOP_KEYS.has(key)) throw input(`Template: unknown top-level key "${key}".`);
  }
  if (rawTemplate.schema !== 1) throw input('Template schema must be 1.');
  assertName(rawTemplate.name);
  if (!parseVersion(rawTemplate.version)) throw input(`Template version must be X.Y.Z[-prerelease] (got ${JSON.stringify(rawTemplate.version)}).`);
  if (typeof rawTemplate.description !== 'string' || !rawTemplate.description.trim() || rawTemplate.description.length > 500) {
    throw input('Template description must be a non-empty string of at most 500 chars.');
  }

  /** @type {Template} */
  const out = { schema: 1, name: /** @type {string} */ (rawTemplate.name), version: /** @type {string} */ (rawTemplate.version), description: rawTemplate.description.trim() };

  if (rawTemplate.recipe !== undefined) {
    const { errors } = validateRecipe(rawTemplate.recipe);
    if (errors.length) throw input(`Template recipe is invalid: ${errors.join('; ')}.`);
    out.recipe = clone(rawTemplate.recipe);
  }

  if (rawTemplate.routing !== undefined) {
    const routing = /** @type {{ version?: unknown, rules?: unknown, [key: string]: unknown }} */ (rawTemplate.routing);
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
      const errMessage = /** @type {{ message?: unknown } | null | undefined} */ (err)?.message;
      throw input(`Template routing is invalid: ${errMessage ?? String(err)}`);
    }
    out.routing = /** @type {TemplateRouting} */ (clone(routing));
  }

  if (rawTemplate.skills !== undefined) {
    if (!Array.isArray(rawTemplate.skills) || rawTemplate.skills.length > MAX_TEMPLATE_SKILLS) {
      throw input(`Template skills must be an array of at most ${MAX_TEMPLATE_SKILLS} refs.`);
    }
    out.skills = rawTemplate.skills.map(validateSkillRef);
    if (new Set(out.skills.map((s) => s.path)).size !== out.skills.length) throw input('Template skills: duplicate paths.');
  }

  if (rawTemplate.requires !== undefined) out.requires = validateRequires(rawTemplate.requires);

  if (Buffer.byteLength(canonicalJson(out), 'utf8') > MAX_TEMPLATE_BYTES) {
    throw input(`Template exceeds ${MAX_TEMPLATE_BYTES} bytes.`);
  }
  return out;
}

/**
 * @param {unknown} now
 * @returns {string}
 */
function nowIso(now) {
  const value = typeof now === 'function' ? /** @type {() => unknown} */ (now)() : now;
  const parsed = value instanceof Date ? value.getTime()
    : typeof value === 'number' ? value
    : value !== undefined ? Date.parse(/** @type {string} */ (value)) : NaN;
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString();
}

/**
 * @param {string} file
 * @param {ReadJsonOpts} [opts]
 * @returns {unknown}
 */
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
    const errMessage = /** @type {{ message?: unknown } | null | undefined} */ (err)?.message;
    throw fail(code, `Invalid JSON in ${file}: ${errMessage}`);
  }
}

/** @type {(message: string) => TemplateError} */
const hashMismatch = (message) => fail('E_HASH_MISMATCH', message);

/**
 * Resolve `rel` (posix segments) under `root`, refusing escapes.
 * @param {string} root
 * @param {string} relPosix
 * @returns {string}
 */
function insideRoot(root, relPosix) {
  const resolved = path.resolve(root, ...relPosix.split('/'));
  const base = path.resolve(root);
  if (resolved !== base && !resolved.startsWith(base + path.sep)) throw input(`Path escapes its directory: ${relPosix}`);
  return resolved;
}

/**
 * @param {string} refPath
 * @param {Buffer} bytes
 * @returns {void}
 */
function checkSkillContent(refPath, bytes) {
  const { role, fileName } = parseSkillPath(refPath);
  try {
    validateSkill({ dirRole: role, fileName, text: bytes.toString('utf8') });
  } catch (err) {
    const errMessage = /** @type {{ message?: unknown } | null | undefined} */ (err)?.message;
    throw input(`Skill ${refPath} is not a valid role skill: ${errMessage}`);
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
 * for deterministic tests. `options.signingKey` ({privateKeyPem, fingerprint?})
 * attaches an Ed25519 signature block to the manifest; an invalid or
 * mismatched key refuses before anything is written.
 * @param {string} dir
 * @param {string} registryDir
 * @param {PublishOpts} [opts]
 * @returns {PublishResult}
 */
export function publishTemplate(dir, registryDir, { actor = null, now, signingKey = null } = {}) {
  if (typeof dir !== 'string' || !dir || typeof registryDir !== 'string' || !registryDir) {
    throw input('publishTemplate requires a template directory and a registry directory.');
  }
  if (actor !== null && (typeof actor !== 'string' || !actor.trim() || actor.length > 128)) {
    throw input('Template publisher actor must be a non-empty string of at most 128 chars.');
  }
  const sourceDir = path.resolve(dir);
  const raw = readJsonFile(path.join(sourceDir, TEMPLATE_FILE));
  const template = validateTemplate(raw);

  /** @type {Array<{ path: string, digest: string, bytes: Buffer }>} */
  const skills = [];
  /** @type {SkillRef[]} */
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

  /** @type {Template} */
  const stamped = { ...template };
  if (template.skills) stamped.skills = stampedSkills;
  const templateSha256 = sha256(canonicalJson(stamped));
  /** @type {PublishManifest} */
  const manifest = {
    schema: 1,
    name: template.name,
    version: template.version,
    templateSha256,
    skills: Object.fromEntries(skills.map((s) => [s.path, s.digest])),
    publishedAt: nowIso(now),
    publisher: actor ? actor.trim() : null,
  };
  /** @type {PublishManifest} */
  let manifestForWrite = manifest;
  if (signingKey !== null && signingKey !== undefined) {
    if (!signingKey || typeof signingKey !== 'object' || Array.isArray(signingKey)) {
      throw input('publishTemplate signingKey must be an object {privateKeyPem, fingerprint?}.');
    }
    manifestForWrite = { ...manifest, signature: signManifest(manifest, signingKey.privateKeyPem, signingKey.fingerprint) };
  }

  const destDir = insideRoot(path.resolve(registryDir), `${template.name}/${template.version}`);
  if (fs.existsSync(destDir)) {
    /** @type {PublishManifest | null} */
    let existing = null;
    try { existing = JSON.parse(fs.readFileSync(path.join(destDir, 'manifest.json'), 'utf8')); } catch { existing = null; }
    const sameSkills = existing && canonicalJson(existing.skills ?? {}) === canonicalJson(manifest.skills);
    if (existing?.templateSha256 === templateSha256 && sameSkills) {
      const existingManifest = /** @type {PublishManifest} */ (existing);
      if (signingKey && !existingManifest.signature) {
        const signed = { ...existingManifest, signature: signManifest(existingManifest, signingKey.privateKeyPem, signingKey.fingerprint) };
        writeAtomic(path.join(destDir, 'manifest.json'), `${JSON.stringify(signed, null, 2)}\n`);
        return { name: template.name, version: template.version, dir: destDir, templateSha256, manifest: signed, alreadyPublished: true };
      }
      return { name: template.name, version: template.version, dir: destDir, templateSha256, manifest: existingManifest, alreadyPublished: true };
    }
    throw fail('E_CONFLICT', `Template ${template.name}@${template.version} is already published with different content.`);
  }

  const registryRoot = path.resolve(registryDir);
  fs.mkdirSync(registryRoot, { recursive: true });
  const staging = fs.mkdtempSync(path.join(registryRoot, '.publish-'));
  try {
    fs.writeFileSync(path.join(staging, 'template.json'), `${JSON.stringify(stamped, null, 2)}\n`);
    fs.writeFileSync(path.join(staging, 'manifest.json'), `${JSON.stringify(manifestForWrite, null, 2)}\n`);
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
  return { name: template.name, version: template.version, dir: destDir, templateSha256, manifest: manifestForWrite, alreadyPublished: false };
}

/**
 * Attach (or replace) the Ed25519 signature block on an already-published
 * entry's manifest.json, written atomically (lock.mjs writeAtomic). With
 * `keyringPath`, the signer's public key is enrolled into that keyring file
 * first. Returns the updated manifest object.
 * @param {string} entryDir
 * @param {string} privateKeyPem
 * @param {{ keyringPath?: string | null }} [opts]
 * @returns {PublishManifest}
 */
export function signPublishedTemplate(entryDir, privateKeyPem, { keyringPath = null } = {}) {
  if (typeof entryDir !== 'string' || !entryDir) throw input('signPublishedTemplate requires a published entry directory.');
  const dir = path.resolve(entryDir);
  const manifestFile = path.join(dir, 'manifest.json');
  if (!fs.existsSync(manifestFile)) throw fail('E_NOT_FOUND', `Published template entry not found: ${dir}`);
  /** @type {PublishManifest} */
  const manifest = /** @type {PublishManifest} */ (readJsonFile(manifestFile));
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw input('Registry manifest must be a JSON object.');
  const signature = signManifest(manifest, privateKeyPem);
  if (keyringPath) addKey(path.resolve(keyringPath), publicKeyFromPrivate(privateKeyPem));
  const updated = { ...manifest, signature };
  writeAtomic(manifestFile, `${JSON.stringify(updated, null, 2)}\n`);
  return updated;
}

/**
 * @param {string} registryDir
 * @param {string} name
 * @returns {string[]}
 */
function registryVersions(registryDir, name) {
  const nameDir = path.join(path.resolve(registryDir), name);
  if (!fs.existsSync(nameDir)) throw fail('E_NOT_FOUND', `Template not found in registry: ${name}`);
  /** @type {string[]} */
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
 * Everything is verified before any write; byte-identical files are skipped,
 * differing files refuse E_CONFLICT unless `force`.
 *
 * Signature precedence: when a verifier is supplied the manifest signature
 * is authenticated BEFORE the template/skill hash checks (a tampered
 * manifest field therefore refuses E_SIGNATURE, while tampered template
 * bytes under an intact manifest pass the signature and refuse
 * E_HASH_MISMATCH). Verifiers: pass a `keyring` object (the default Ed25519
 * verification from release-signing.mjs; the CLI loads it from a file) or a
 * legacy `verifySignature(manifest, signature)` hook — not both. Verification
 * runs when `requireSignature` is set, a keyring/hook is supplied, or the
 * manifest carries a signature block; an unsigned manifest with none of
 * those keeps today's hash-only behavior byte-identically. Every signature
 * refusal is E_SIGNATURE before any write.
 * @param {string} registryDir
 * @param {string} name
 * @param {string | null | undefined} version
 * @param {string} targetDir
 * @param {InstallOpts} [opts]
 * @returns {Promise<InstallResult>}
 */
export async function installTemplate(registryDir, name, version, targetDir, {
  force = false, verifySignature = null, signature = null, requireSignature = false, keyring = null,
} = {}) {
  assertName(name, 'name');
  if (typeof targetDir !== 'string' || !targetDir) throw input('installTemplate requires a target directory.');
  if (typeof registryDir !== 'string' || !registryDir) throw input('installTemplate requires a registry directory.');

  /** @type {string | null} */
  let chosen = version ?? null;
  if (chosen !== null && !parseVersion(chosen)) throw input(`Invalid template version: ${JSON.stringify(chosen)}.`);
  if (chosen === null) {
    const versions = registryVersions(registryDir, name);
    chosen = /** @type {string} */ (versions[versions.length - 1]);
  }
  const entryDir = insideRoot(path.resolve(registryDir), `${name}/${chosen}`);
  const manifestFile = path.join(entryDir, 'manifest.json');
  if (!fs.existsSync(manifestFile)) throw fail('E_NOT_FOUND', `Template not found in registry: ${name}@${chosen}.`);
  /** @type {PublishManifest} */
  const manifest = /** @type {PublishManifest} */ (readJsonFile(manifestFile, { code: 'E_HASH_MISMATCH' }));
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)
    || manifest.name !== name || manifest.version !== chosen
    || typeof manifest.templateSha256 !== 'string' || !SHA256_RE.test(manifest.templateSha256)
    || !manifest.skills || typeof manifest.skills !== 'object' || Array.isArray(manifest.skills)) {
    throw hashMismatch(`Registry manifest for ${name}@${chosen} is malformed or does not match its path.`);
  }

  // Signature authentication comes before hash checks (see doc comment):
  // the manifest's own hashes are only trusted once its signature verifies.
  /** @type {string | null} */
  let signatureKeyFingerprint = null;
  const manifestSignature = manifest.signature ?? null;
  const effectiveSignature = signature ?? manifestSignature;
  const hasKeyring = keyring !== null && keyring !== undefined;
  const hasHook = verifySignature !== null && verifySignature !== undefined;
  if (hasKeyring && hasHook) throw input('installTemplate accepts either a keyring or a verifySignature hook, not both.');
  if (hasKeyring) {
    if (effectiveSignature === null || effectiveSignature === undefined) {
      throw fail('E_SIGNATURE', 'A signature is required but none was found on the manifest.');
    }
    try {
      signatureKeyFingerprint = verifyManifestSignature(manifest, effectiveSignature, keyring).keyFingerprint;
    } catch (err) {
      const errObj = /** @type {{ code?: unknown, message?: unknown } | null | undefined} */ (err);
      if (errObj?.code === 'E_SIGNATURE') throw err;
      throw fail('E_SIGNATURE', `Signature verification failed: ${errObj?.message ?? String(err)}`);
    }
  } else if (hasHook) {
    if (typeof verifySignature !== 'function') throw input('verifySignature must be a function.');
    if (requireSignature && (effectiveSignature === null || effectiveSignature === undefined)) {
      throw fail('E_SIGNATURE', 'A signature is required but none was supplied.');
    }
    /** @type {unknown} */
    let verdict;
    try {
      verdict = await verifySignature(manifest, effectiveSignature ?? null);
    } catch (err) {
      const errObj = /** @type {{ message?: unknown } | null | undefined} */ (err);
      throw fail('E_SIGNATURE', `Signature verification failed: ${errObj?.message ?? String(err)}`);
    }
    if (!verdict) throw fail('E_SIGNATURE', 'Signature verification refused this template.');
  } else if (requireSignature || manifestSignature !== null) {
    throw fail('E_SIGNATURE', requireSignature
      ? 'A signature is required but no keyring or verifySignature hook was supplied.'
      : 'Manifest carries a signature but no keyring was supplied to verify it.');
  }

  const template = validateTemplate(readJsonFile(path.join(entryDir, 'template.json'), { code: 'E_HASH_MISMATCH' }));
  if (template.name !== name || template.version !== chosen) {
    throw hashMismatch(`Registry template identity does not match ${name}@${chosen}.`);
  }
  if (sha256(canonicalJson(template)) !== manifest.templateSha256) {
    throw hashMismatch(`Registry template for ${name}@${chosen} does not match its manifest sha256.`);
  }

  /** @type {Array<{ rel: string, bytes: Buffer }>} */
  const plan = [];
  if (template.recipe) plan.push({ rel: 'silka.json', bytes: Buffer.from(`${JSON.stringify(template.recipe, null, 2)}\n`) });
  if (template.routing) plan.push({ rel: '.silka/routing.json', bytes: Buffer.from(`${JSON.stringify(template.routing, null, 2)}\n`) });

  /** @type {Set<string>} */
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

  const targetRoot = path.resolve(targetDir);
  /** @type {Array<{ rel: string, bytes: Buffer, dest: string }>} */
  const writes = [];
  /** @type {string[]} */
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
    signatureKeyFingerprint,
  };
}

/**
 * List published templates (name/version sorted, versions numeric-ascending).
 * @param {string} registryDir
 * @returns {TemplateListEntry[]}
 */
export function listTemplates(registryDir) {
  if (typeof registryDir !== 'string' || !registryDir) throw input('listTemplates requires a registry directory.');
  const root = path.resolve(registryDir);
  if (!fs.existsSync(root)) return [];
  /** @type {TemplateListEntry[]} */
  const out = [];
  for (const nameEntry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!nameEntry.isDirectory() || nameEntry.name.startsWith('.')) continue;
    const nameDir = path.join(root, nameEntry.name);
    for (const versionEntry of fs.readdirSync(nameDir, { withFileTypes: true })) {
      if (!versionEntry.isDirectory() || !parseVersion(versionEntry.name)) continue;
      const manifestFile = path.join(nameDir, versionEntry.name, 'manifest.json');
      if (!fs.existsSync(manifestFile)) continue;
      /** @type {PublishManifest} */
      let manifest;
      try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); } catch { continue; }
      out.push({
        name: manifest.name ?? nameEntry.name,
        version: manifest.version ?? versionEntry.name,
        publisher: manifest.publisher ?? null,
        publishedAt: manifest.publishedAt ?? null,
        templateSha256: manifest.templateSha256 ?? null,
        skills: manifest.skills ?? {},
        signedBy: manifest.signature?.keyFingerprint ?? null,
      });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name) || compareVersions(a.version, b.version));
}

/**
 * @param {string[]} argv
 * @returns {{ positional: string[], flags: TemplateFlags }}
 */
function parseTemplateArgs(argv) {
  /** @type {string[]} */
  const positional = [];
  /** @type {TemplateFlags} */
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = /** @type {string} */ (argv[i]);
    if (arg === '--force') flags.force = true;
    else if (arg === '--json') flags.json = true;
    else if (arg === '--require-signature') flags['require-signature'] = true;
    else if (arg === '--registry' || arg === '--target' || arg === '--actor' || arg === '--out' || arg === '--key' || arg === '--keyring') {
      const value = argv[i + 1];
      if (!value) throw new Error(`Missing value for ${arg}.`);
      flags[arg.slice(2)] = value;
      i += 1;
    } else if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`);
    else positional.push(arg);
  }
  return { positional, flags };
}

const TEMPLATE_USAGE = 'Usage: silka template publish <dir> --registry <dir> [--actor <name>] [--key <priv.pem>] [--keyring <ring.json>] | silka template install <name>[@<version>] --registry <dir> --target <dir> [--force] [--keyring <ring.json>] [--require-signature] | silka template list --registry <dir> [--json] | silka template keygen --out <dir> | silka template sign <registryDir>/<name>/<version> --key <priv.pem> [--keyring <ring.json>]';

/**
 * `silka template publish|install|list|keygen|sign` — thin CLI over the library above. Key material enters only as file paths here; the library takes strings/objects.
 * @param {string[]} argv
 * @param {string} [cwd]
 * @returns {Promise<unknown>}
 */
export async function templateCommand(argv, cwd = process.cwd()) {
  const [sub, ...rest] = argv;
  const { positional, flags } = parseTemplateArgs(rest);
  /** @type {(value: string) => string} */
  const resolveFromCwd = (value) => path.resolve(cwd, value);
  /** @type {(file: string) => string} */
  const readKeyFile = (file) => {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch (err) {
      const errObj = /** @type {{ code?: unknown } | null | undefined} */ (err);
      if (errObj?.code === 'ENOENT') throw fail('E_NOT_FOUND', `Signing key file not found: ${file}`);
      throw err;
    }
  };
  if (sub === 'keygen') {
    if (positional.length || !flags.out) throw new Error(TEMPLATE_USAGE);
    const outDir = resolveFromCwd(flags.out);
    fs.mkdirSync(outDir, { recursive: true });
    const privatePath = path.join(outDir, 'signing-private.pem');
    const publicPath = path.join(outDir, 'signing-public.pem');
    if (fs.existsSync(privatePath) || fs.existsSync(publicPath)) {
      throw new Error(`Refusing to overwrite existing key material in ${outDir}.`);
    }
    const keypair = generateKeypair();
    fs.writeFileSync(privatePath, keypair.privateKeyPem, { flag: 'wx', mode: 0o600 });
    try {
      fs.writeFileSync(publicPath, keypair.publicKeyPem, { flag: 'wx', mode: 0o644 });
    } catch (err) {
      fs.rmSync(privatePath, { force: true });
      throw err;
    }
    const result = { out: outDir, privateKey: privatePath, publicKey: publicPath, fingerprint: fingerprintOfPublicKey(keypair.publicKeyPem) };
    console.log(JSON.stringify(result, null, 2));
    return result;
  }
  if (sub === 'sign') {
    if (positional.length !== 1 || !flags.key) throw new Error(TEMPLATE_USAGE);
    const entryDir = resolveFromCwd(/** @type {string} */ (positional[0]));
    const privateKeyPem = readKeyFile(resolveFromCwd(flags.key));
    const manifest = signPublishedTemplate(entryDir, privateKeyPem, {
      keyringPath: flags.keyring ? resolveFromCwd(flags.keyring) : null,
    });
    const result = { dir: entryDir, manifest };
    console.log(JSON.stringify(result, null, 2));
    return result;
  }
  if (sub === 'publish') {
    if (positional.length !== 1 || !flags.registry) throw new Error(TEMPLATE_USAGE);
    if (flags.keyring && !flags.key) throw new Error(`--keyring requires --key.\n${TEMPLATE_USAGE}`);
    const signingKey = flags.key ? { privateKeyPem: readKeyFile(resolveFromCwd(flags.key)) } : null;
    const result = publishTemplate(resolveFromCwd(/** @type {string} */ (positional[0])), resolveFromCwd(flags.registry), { actor: flags.actor ?? null, signingKey });
    if (flags.keyring) addKey(resolveFromCwd(flags.keyring), publicKeyFromPrivate(/** @type {SigningKey} */ (signingKey).privateKeyPem));
    console.log(JSON.stringify(result, null, 2));
    return result;
  }
  if (sub === 'install') {
    const at = positional[0]?.lastIndexOf('@') ?? -1;
    const name = at > 0 ? /** @type {string} */ (positional[0]).slice(0, at) : positional[0];
    const version = at > 0 ? /** @type {string} */ (positional[0]).slice(at + 1) : undefined;
    if (positional.length !== 1 || !name || !flags.registry || !flags.target) throw new Error(TEMPLATE_USAGE);
    const keyring = flags.keyring ? loadKeyring(resolveFromCwd(flags.keyring)) : null;
    const result = await installTemplate(resolveFromCwd(flags.registry), name, version, resolveFromCwd(flags.target), {
      force: Boolean(flags.force),
      requireSignature: Boolean(flags['require-signature']),
      ...(keyring ? { keyring } : {}),
    });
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

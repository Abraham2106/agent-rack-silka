// Role skills are tracked Markdown files under `.silka/skills/<role>/<name>.md`.
// Their `---` header declares `role:` and `scope:`. The loader treats the body as text, never executable code.
// Invalid records are reported without blocking launch.
import fs from 'node:fs';
import path from 'node:path';
import { selectByScope } from './memory.mjs';

export const SKILL_ROLES = ['implementer', 'reviewer', 'verifier'];
const LEGACY_SKILL_ROLES = new Map([
  ['implementador', 'implementer'], ['revisor', 'reviewer'], ['verificador', 'verifier'],
]);

/**
 * @typedef {Record<string, string>} SkillHeader
 * @typedef {{ name: string, role: string, scope: string[], body: string }} Skill
 * @typedef {Skill & { path: string, bytes: number }} LoadedSkill
 * @typedef {{ path: string, reason: string }} InvalidSkill
 */

/**
 * @param {string} role
 * @returns {string}
 */
function normalizeSkillRole(role) {
  return LEGACY_SKILL_ROLES.get(role) ?? role;
}
export const SKILLS_BUDGET_BYTES = 3072;

// Role of the task (routing.mjs: plan, implement, review) - > role of skill.
const TASK_ROLE_TO_SKILL = new Map([
  ['implement', 'implementer'], ['review', 'reviewer'],
  ['implementar', 'implementer'], ['revisar', 'reviewer'],
]);

/**
 * @param {unknown} taskRole
 * @returns {string}
 */
export function skillRoleForTask(taskRole) {
  return TASK_ROLE_TO_SKILL.get(String(taskRole || '')) || '';
}

/**
 * @param {unknown} workspace
 * @returns {string}
 */
function skillsDir(workspace) {
  return path.join(path.resolve(String(workspace)), '.silka', 'skills');
}

/**
 * `---` header with `clave: valor` pairs; the body is the rest of the file.
 * @param {string} text
 * @returns {{ header: SkillHeader, body: string }}
 */
export function parseSkillText(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return { header: {}, body: text };
  /** @type {SkillHeader} */
  const header = {};
  for (const line of /** @type {string} */ (match[1]).split(/\r?\n/)) {
    const kv = /^\s*([\w-]+)\s*:\s*(.*)$/.exec(line);
    if (kv) header[/** @type {string} */ (kv[1]).toLowerCase()] = /** @type {string} */ (kv[2]).trim();
  }
  return { header, body: text.slice(/** @type {string} */ (match[0]).length) };
}

/**
 * @param {string} name
 * @returns {boolean}
 */
function safeName(name) {
  return /^[\w][\w.-]*$/.test(name) && !name.includes('..');
}

/**
 * @param {unknown} raw
 * @returns {string[]}
 */
function splitScope(raw) {
  return String(raw ?? '').split(/[,;]/).map((s) => s.trim()).filter(Boolean);
}

/**
 * Valid a file already read. Return the skill or release with the cause (shown in `skills ls`).
 * @param {{ dirRole: string, fileName: string, text: string }} options
 * @returns {Skill}
 */
export function validateSkill({ dirRole, fileName, text }) {
  const name = fileName.replace(/\.md$/i, '');
  if (!safeName(name)) throw new Error('Invalid filename: it must stay within the skill directory');
  const { header, body } = parseSkillText(text);
  const rawRole = header.role ?? header.rol;
  const role = normalizeSkillRole(/** @type {string} */ (rawRole));
  if (!rawRole) throw new Error('The header is missing role');
  if (!SKILL_ROLES.includes(role)) throw new Error(`Unknown role "${rawRole}"`);
  if (role !== normalizeSkillRole(dirRole)) throw new Error(`Role "${rawRole}" does not match directory "${dirRole}"`);
  const scope = splitScope(header.scope ?? header.alcance);
  if (!scope.length) throw new Error('The header is missing scope');
  if (scope.some((s) => s.split(/[\\/]/).includes('..'))) throw new Error('Scope cannot leave the directory using ".."');
  const content = body.trim();
  if (!content) throw new Error('The skill is empty');
  return { name, role, scope, body: content };
}

/**
 * Read all the skills of the workspace. He never launches: what fails goes to `invalid` with his cause.
 * @param {unknown} workspace
 * @returns {{ valid: LoadedSkill[], invalid: InvalidSkill[] }}
 */
export function readSkills(workspace) {
  /** @type {LoadedSkill[]} */
  const valid = [];
  /** @type {InvalidSkill[]} */
  const invalid = [];
  const root = skillsDir(workspace);
  let roleDirs;
  try {
    roleDirs = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return { valid, invalid };
  }
  for (const dirent of roleDirs) {
    if (!dirent.isDirectory() || !SKILL_ROLES.includes(normalizeSkillRole(dirent.name))) continue;
    const dir = path.join(root, dirent.name);
    let files;
    try {
      files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.md')).sort();
    } catch {
      continue;
    }
    for (const fileName of files) {
      const file = path.join(dir, fileName);
      const rel = path.posix.join('.silka/skills', dirent.name, fileName);
      // RS-05: a name that tries to leave the folder is rejected without reading the file.
      if (!safeName(fileName.replace(/\.md$/i, ''))) {
        invalid.push({ path: rel, reason: 'Invalid filename: it must stay within the skill directory' });
        continue;
      }
      try {
        const skill = validateSkill({ dirRole: dirent.name, fileName, text: fs.readFileSync(file, 'utf8') });
        valid.push({ ...skill, path: rel, bytes: Buffer.byteLength(skill.body, 'utf8') });
      } catch (error) {
        invalid.push({ path: rel, reason: (/** @type {Error} */ (error)).message });
      }
    }
  }
  valid.sort((a, b) => a.role.localeCompare(b.role) || a.name.localeCompare(b.name));
  return { valid, invalid };
}

/**
 * @param {LoadedSkill} skill
 * @returns {string}
 */
function skillBlock(skill) {
  return `### ${skill.name} (${skill.path})\n${skill.body}\n\n`;
}

/**
 * Block that previews the task of a task: only skills of the role of skill of the task whose
 * range matches, within SKILLS_BUDGET_BYTES. What is not to be cited by reference.
 * Empty if there is nothing applicable or if something fails (never prevents the launch).
 */
/**
 * @param {unknown} workspace
 * @param {{ taskRole?: unknown, scope?: string | string[] }} [options]
 * @returns {string}
 */
export function skillsPrefix(workspace, { taskRole, scope = [] } = {}) {
  return skillsPrefixForRole(workspace, skillRoleForTask(taskRole), scope);
}

/**
 * Same block for a direct role such as reviewer or verifier.
 * @param {unknown} workspace
 * @param {string} role
 * @param {string | string[]} [scope]
 * @returns {string}
 */
export function skillsPrefixForRole(workspace, role, scope = []) {
  try {
    role = normalizeSkillRole(role);
    if (!role) return '';
    const candidates = readSkills(workspace).valid.filter((skill) => skill.role === role);
    if (!candidates.length) return '';
    const { picked, rest } = selectByScope(
      candidates.map((skill) => ({ ...skill, tags: skill.scope, at: '' })),
      scope,
      { budget: SKILLS_BUDGET_BYTES, lineOf: (entry) => skillBlock(entry) },
    );
    if (!picked.length && !rest.length) return '';
    const lines = [`Skills for the ${role} role (Silka) in this scope:`, ''];
    for (const skill of picked) lines.push(skillBlock(skill).trimEnd(), '');
    if (rest.length) {
      lines.push(`${rest.length} additional skills exceed the context limit: .silka/skills/ (silka skills ls).`, '');
    }
    return `${lines.join('\n')}\n`;
  } catch {
    return '';
  }
}

/**
 * silka skills ls [--json] [--workspace dir]: role, scope and size; the invalid with their cause.
 * @param {string[]} argv
 * @param {string} [cwd]
 * @returns {{ valid: Array<{ name: string, role: string, scope: string[], path: string, bytes: number }>, invalid: InvalidSkill[] } | { valid: LoadedSkill[], invalid: InvalidSkill[] }}
 */
export function skillsCommand(argv, cwd = process.cwd()) {
  const [sub, ...rest] = argv;
  if (sub !== 'ls') throw new Error('Usage: silka skills ls [--json] [--workspace dir]');
  const wsIndex = rest.indexOf('--workspace');
  const ws = wsIndex >= 0 && rest[wsIndex + 1] ? rest[wsIndex + 1] : cwd;
  const { valid, invalid } = readSkills(ws);
  if (rest.includes('--json')) {
    const out = {
      valid: valid.map(({ name, role, scope, path: file, bytes }) => ({ name, role, scope, path: file, bytes })),
      invalid,
    };
    console.log(JSON.stringify(out, null, 2));
    return out;
  }
  if (!valid.length && !invalid.length) console.log('No skills in .silka/skills/');
  for (const skill of valid) {
    console.log(`${skill.role}\t${skill.scope.join(', ')}\t${skill.bytes} B\t${skill.path}`);
  }
  for (const item of invalid) console.log(`INVALID\t${item.path}\t${item.reason}`);
  return { valid, invalid };
}

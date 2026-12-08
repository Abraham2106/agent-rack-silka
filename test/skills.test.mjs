import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readSkills, skillsPrefix, skillRoleForTask, SKILLS_BUDGET_BYTES } from '../src/silka/skills.mjs';

function tempWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'silka-skills-'));
}

function writeSkill(ws, role, fileName, text) {
  const dir = path.join(ws, '.silka', 'skills', role);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, fileName), text);
}

function skillText({ rol = 'implementador', alcance = 'src/silka/ui/', body = 'Cuidar el render.' } = {}) {
  return `---\nrol: ${rol}\nalcance: ${alcance}\n---\n${body}\n`;
}

test('RS-01 a skill with no role in the header is ignored with its cause and does not break the reading', () => {
  const ws = tempWorkspace();
  writeSkill(ws, 'implementador', 'sin-rol.md', '---\nalcance: src/silka/\n---\nHola\n');
  writeSkill(ws, 'implementador', 'buena.md', skillText({ alcance: 'src/silka/ui/' }));
  const { valid, invalid } = readSkills(ws);
  assert.deepEqual(valid.map((s) => s.name), ['buena']);
  assert.equal(invalid.length, 1);
  assert.match(invalid[0].path, /sin-rol\.md$/);
  assert.match(invalid[0].reason, /missing role/);
});

test('RS-01 a skill whose role does not match your folder or without scope is rejected', () => {
  const ws = tempWorkspace();
  writeSkill(ws, 'revisor', 'mal.md', skillText({ rol: 'implementador' }));
  writeSkill(ws, 'revisor', 'sin-alcance.md', '---\nrol: revisor\n---\nRevisar.\n');
  const { valid, invalid } = readSkills(ws);
  assert.equal(valid.length, 0);
  assert.equal(invalid.length, 2);
  assert.ok(invalid.some((i) => /does not match directory/.test(i.reason)));
  assert.ok(invalid.some((i) => /missing scope/.test(i.reason)));
});

test('English frontmatter and legacy skills work with the same task role', () => {
  const ws = tempWorkspace();
  writeSkill(ws, 'implementer', 'current.md', '---\nrole: implementer\nscope: src/\n---\nCURRENT-SKILL\n');
  writeSkill(ws, 'implementador', 'legacy.md', '---\nrol: implementador\nalcance: src/\n---\nLEGACY-SKILL\n');
  const prefix = skillsPrefix(ws, { taskRole: 'implement', scope: ['src/main.mjs'] });
  assert.match(prefix, /CURRENT-SKILL/);
  assert.match(prefix, /LEGACY-SKILL/);
  assert.equal(readSkills(ws).invalid.length, 0);
});

test('RS-05 a name that tries to go out with.. "is rejected without reading the file', () => {
  const ws = tempWorkspace();
  writeSkill(ws, 'implementador', 'a..b.md', skillText());
  const { valid, invalid } = readSkills(ws);
  assert.equal(valid.length, 0);
  assert.equal(invalid.length, 1);
  assert.match(invalid[0].reason, /must stay within the skill directory/);
});

test('RS-02 only the skills of the role of the task and the matching scope', () => {
  const ws = tempWorkspace();
  writeSkill(ws, 'implementador', 'ui.md', skillText({ alcance: 'src/silka/ui/', body: 'Regla UI.' }));
  writeSkill(ws, 'implementador', 'tasks.md', skillText({ alcance: 'src/silka/tasks/', body: 'Regla tareas.' }));
  writeSkill(ws, 'revisor', 'rev-ui.md', skillText({ rol: 'revisor', alcance: 'src/silka/ui/', body: 'Revisa UI.' }));
  const prefix = skillsPrefix(ws, { taskRole: 'implementar', scope: ['src/silka/ui/'] });
  assert.match(prefix, /Regla UI\./);
  assert.doesNotMatch(prefix, /Regla tareas\./);
  assert.doesNotMatch(prefix, /Revisa UI\./);
  assert.match(prefix, /Skills for the implementer role/);
});

test('RS-03 the 3 KB cap leaves the rest by reference', () => {
  const ws = tempWorkspace();
  const big = 'x'.repeat(2000);
  writeSkill(ws, 'implementador', 'a.md', skillText({ alcance: 'src/silka/', body: `A ${big}` }));
  writeSkill(ws, 'implementador', 'b.md', skillText({ alcance: 'src/silka/', body: `B ${big}` }));
  const prefix = skillsPrefix(ws, { taskRole: 'implementar', scope: ['src/silka/ui/'] });
  assert.ok(Buffer.byteLength(prefix, 'utf8') <= SKILLS_BUDGET_BYTES + 200);
  assert.match(prefix, /A xxx/);
  assert.doesNotMatch(prefix, /B xxx/);
  assert.match(prefix, /1 additional skills exceed the context limit/);
});

test('the task of planning or verifying does not receive skills and without skills there is no prefix', () => {
  const ws = tempWorkspace();
  writeSkill(ws, 'implementador', 'ui.md', skillText({ alcance: 'src/silka/ui/' }));
  assert.equal(skillsPrefix(ws, { taskRole: 'planificar', scope: ['src/silka/ui/'] }), '');
  assert.equal(skillRoleForTask('revisar'), 'reviewer');
  assert.equal(skillsPrefix(tempWorkspace(), { taskRole: 'implementar', scope: ['src/silka/ui/'] }), '');
});

test('RS-04 silka skills ls shows the valid and marks the invalid with its cause; --json for the manager', async () => {
  const { skillsCommand } = await import('../src/silka/skills.mjs');
  const ws = tempWorkspace();
  writeSkill(ws, 'implementador', 'ui.md', skillText({ alcance: 'src/silka/ui/' }));
  writeSkill(ws, 'revisor', 'rev.md', skillText({ rol: 'revisor', alcance: 'src/silka/' }));
  writeSkill(ws, 'implementador', 'roto.md', '---\nalcance: src/\n---\nSin rol.\n');
  const lines = [];
  const original = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    skillsCommand(['ls', '--workspace', ws]);
    skillsCommand(['ls', '--json', '--workspace', ws]);
  } finally {
    console.log = original;
  }
  const text = lines.slice(0, -1).join('\n');
  assert.match(text, /implementer\tsrc\/silka\/ui\/\t\d+ B\t\.silka\/skills\/implementador\/ui\.md/);
  assert.match(text, /reviewer\tsrc\/silka\/\t/);
  assert.match(text, /INVALID\t\.silka\/skills\/implementador\/roto\.md\tThe header is missing role/);
  const json = JSON.parse(lines[lines.length - 1]);
  assert.equal(json.valid.length, 2);
  assert.equal(json.invalid.length, 1);
  assert.deepEqual(json.valid.find((s) => s.name === 'ui').scope, ['src/silka/ui/']);
});

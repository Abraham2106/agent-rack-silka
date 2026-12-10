// PACKAGING (MISSION §7.15): local template registry — publish/install by
// content hash, tamper refusal, idempotent install, signature hook, and the
// npm `files` allowlist. Temp dirs only; no network (`npm pack --dry-run` is local).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readRecipe } from '../src/silka/tasks/recipe.mjs';
import { readSkills } from '../src/silka/skills.mjs';
import { loadRouting } from '../src/silka/routing.mjs';
import {
  canonicalJson,
  compareVersions,
  installTemplate,
  listTemplates,
  publishTemplate,
  validateTemplate,
} from '../src/silka/templates.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const WIN = process.platform === 'win32';

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function skillText(body = 'Guide body.') {
  return `---\nrole: implementer\nscope: src/\n---\n${body}\n`;
}

function snapshot(dir) {
  const out = {};
  if (!fs.existsSync(dir)) return out;
  const walk = (cur, rel) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(cur, entry.name), childRel);
      else out[childRel] = sha256(fs.readFileSync(path.join(cur, entry.name)));
    }
  };
  walk(dir, '');
  return out;
}

function writeSource(dir, { name = 'web-app', version = '1.2.0', ports = 5, skillBody = 'Guide body.', extra = {} } = {}) {
  const skillDir = path.join(dir, '.silka', 'skills', 'implementer');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'guide.md'), skillText(skillBody));
  const template = {
    schema: 1,
    name,
    version,
    description: 'Web app starter.',
    recipe: { setup: { win: 'npm ci', posix: 'npm ci' }, ports, run: { dev: 'npm run dev' } },
    routing: { version: 1, rules: { implementar: { media: { agent: 'codex', models: ['gpt-x'] } } } },
    skills: [{ path: '.silka/skills/implementer/guide.md' }],
    requires: { engines: { node: '>=20' }, agents: ['codex'] },
    ...extra,
  };
  fs.writeFileSync(path.join(dir, 'silka-template.json'), `${JSON.stringify(template, null, 2)}\n`);
  return template;
}

async function rejectsCode(fn, code) {
  await assert.rejects(async () => { await fn(); }, (err) => {
    assert.equal(err?.code, code, `expected ${code}, got ${err?.code}: ${err?.message}`);
    return true;
  });
}

test('T1 publish+install roundtrip installs a recipe, routing and skill the existing loaders accept', async () => {
  const src = tmp('silka-tpl-src-');
  const registry = path.join(tmp('silka-tpl-reg-'), 'registry');
  const target = path.join(tmp('silka-tpl-target-'), 'app');
  writeSource(src);

  const published = publishTemplate(src, registry, { actor: 'tester', now: () => '2026-01-01T00:00:00.000Z' });
    assert.equal(published.name, 'web-app');
    assert.equal(published.alreadyPublished, false);
    const entry = path.join(registry, 'web-app', '1.2.0');
    const manifest = JSON.parse(fs.readFileSync(path.join(entry, 'manifest.json'), 'utf8'));
    assert.equal(manifest.publisher, 'tester');
    assert.equal(manifest.publishedAt, '2026-01-01T00:00:00.000Z');
    const storedTemplate = JSON.parse(fs.readFileSync(path.join(entry, 'template.json'), 'utf8'));
    assert.equal(manifest.templateSha256, sha256(canonicalJson(storedTemplate)));
    const skillHash = manifest.skills['.silka/skills/implementer/guide.md'];
    assert.match(skillHash, /^[0-9a-f]{64}$/);
    assert.equal(storedTemplate.skills[0].sha256, skillHash);
    assert.equal(sha256(fs.readFileSync(path.join(entry, 'skills', 'implementer', 'guide.md'))), skillHash);
    assert.deepEqual(listTemplates(registry).map((t) => [t.name, t.version]), [['web-app', '1.2.0']]);

    const result = await installTemplate(registry, 'web-app', undefined, target);
    assert.equal(result.alreadyInstalled, false);
    assert.equal(result.version, '1.2.0');

    // Installed recipe loads through the EXISTING recipe loader.
    const { present, recipe, errors } = readRecipe(target);
    assert.equal(present, true);
    assert.deepEqual(errors, []);
    assert.equal(recipe.ports, 5);
    assert.deepEqual(recipe.setup, { win: 'npm ci', posix: 'npm ci' });

    // Installed routing loads through the existing routing loader.
    assert.equal(loadRouting(target).rules.implementar.media.agent, 'codex');
    assert.deepEqual(loadRouting(target).rules.implementar.media.models, ['gpt-x']);

    // Installed skill is valid for the existing skills loader and hash-true.
    const { valid, invalid } = readSkills(target);
    assert.deepEqual(invalid, []);
    assert.deepEqual(valid.map((s) => s.name), ['guide']);
    assert.equal(
      sha256(fs.readFileSync(path.join(target, '.silka/skills/implementer/guide.md'))),
      skillHash,
    );
});

test('T2 tamper: one flipped byte in a registry skill refuses install with zero writes', async () => {
  const src = tmp('silka-tpl-src-');
  const registry = path.join(tmp('silka-tpl-reg-'), 'registry');
  const target = path.join(tmp('silka-tpl-target-'), 'app');
  writeSource(src);
  await publishTemplate(src, registry, { actor: 'tester' });

  const skillFile = path.join(registry, 'web-app', '1.2.0', 'skills', 'implementer', 'guide.md');
  const tampered = Buffer.from(fs.readFileSync(skillFile));
  tampered[0] ^= 0xff;
  fs.writeFileSync(skillFile, tampered);

  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'keep.txt'), 'sentinel\n');
  const before = snapshot(target);
  await rejectsCode(() => installTemplate(registry, 'web-app', '1.2.0', target), 'E_HASH_MISMATCH');
  assert.deepEqual(snapshot(target), before);
});

test('T3 traversal, unknown keys and oversize are E_INPUT with zero writes', async () => {
  const base = tmp('silka-tpl-src-');
  const registry = path.join(tmp('silka-tpl-reg-'), 'registry');
  const good = writeSource(base);

  for (const badPath of ['../escape.md', '.silka/skills/../escape.md', '/abs/escape.md', 'implementer/guide.md', '.silka/skills/implementer/a..b.md']) {
    assert.throws(
      () => validateTemplate({ ...good, skills: [{ path: badPath }] }),
      (err) => err?.code === 'E_INPUT',
      `path ${badPath} must be E_INPUT`,
    );
  }
  assert.throws(
    () => validateTemplate({ ...good, bogus: 1 }),
    (err) => err?.code === 'E_INPUT',
  );
  assert.throws(
    () => validateTemplate({ ...good, description: 'x'.repeat(2000) }),
    (err) => err?.code === 'E_INPUT',
  );

  // Same refusals through publish leave the registry untouched.
  const evil = tmp('silka-tpl-evil-');
  writeSource(evil, { extra: { skills: [{ path: '../escape.md' }] } });
  await rejectsCode(() => publishTemplate(evil, registry), 'E_INPUT');
  assert.equal(fs.existsSync(registry), false);

  const big = tmp('silka-tpl-big-');
  writeSource(big, { skillBody: 'x'.repeat(70_000) });
  await rejectsCode(() => publishTemplate(big, registry), 'E_INPUT');
  assert.equal(fs.existsSync(registry), false);
});

test('T4 idempotent install, force semantics, and numeric version selection', async () => {
  assert.ok(compareVersions('1.10.0', '1.2.0') > 0, '1.10.0 > 1.2.0 (numeric segments)');
  assert.ok(compareVersions('1.0.0', '1.0.0-alpha') > 0, 'release > prerelease');

  const registry = path.join(tmp('silka-tpl-reg-'), 'registry');
  for (const [version, ports] of [['1.0.0', 1], ['1.2.0', 2], ['1.10.0', 10]]) {
    const src = tmp('silka-tpl-src-');
    writeSource(src, { version, ports });
    await publishTemplate(src, registry, { actor: 'tester' });
  }
  assert.deepEqual(listTemplates(registry).map((t) => t.version), ['1.0.0', '1.2.0', '1.10.0']);

  const target = path.join(tmp('silka-tpl-target-'), 'app');
  const first = await installTemplate(registry, 'web-app', undefined, target);
  assert.equal(first.version, '1.10.0', 'latest by numeric segment comparison');
  assert.equal(readRecipe(target).recipe.ports, 10);

  const recipeFile = path.join(target, 'silka.json');
  const mtime = fs.statSync(recipeFile).mtimeMs;
  const again = await installTemplate(registry, 'web-app', undefined, target);
  assert.equal(again.alreadyInstalled, true);
  assert.deepEqual(again.written, []);
  assert.equal(fs.statSync(recipeFile).mtimeMs, mtime, 'idempotent reinstall must not churn mtimes');

  fs.writeFileSync(recipeFile, '{"local":true}\n');
  const drifted = snapshot(target);
  await rejectsCode(() => installTemplate(registry, 'web-app', undefined, target), 'E_CONFLICT');
  assert.deepEqual(snapshot(target), drifted, 'refused overwrite writes nothing');

  const forced = await installTemplate(registry, 'web-app', undefined, target, { force: true });
  assert.equal(forced.alreadyInstalled, false);
  assert.equal(readRecipe(target).recipe.ports, 10);
});

test('T5 pack dry-run honors the files allowlist (bin in, tests/perf/reports/.silka out)', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.private, true, 'npm pack works with private:true (verified); only publish is blocked');
  assert.ok(Array.isArray(pkg.files) && pkg.files.length > 0, 'files allowlist declared');
  assert.ok(pkg.scripts['pack:check'], 'pack:check script declared');

  const r = spawnSync(WIN ? 'npm.cmd' : 'npm', ['pack', '--dry-run', '--json'], {
    cwd: ROOT, encoding: 'utf8', shell: WIN, timeout: 120_000,
  });
  assert.equal(r.status, 0, r.stderr);
  const json = JSON.parse(r.stdout.slice(r.stdout.indexOf('[')));
  const files = json[0].files.map((f) => f.path.replace(/^package\//, ''));
  for (const required of [
    'src/silka/cli.mjs',
    'src/silka/templates.mjs',
    'scripts/setup.mjs',
    'scripts/setup-native.mjs',
    'scripts/pack-check.mjs',
    'shims/agent-shim.mjs',
    'skills/delegate/SKILL.md',
  ]) assert.ok(files.includes(required), `tarball must contain ${required}`);
  for (const bannedPrefix of ['test/', 'evals/perf/', 'evals/reports/', '.silka/', 'docs/']) {
    assert.ok(!files.some((f) => f.startsWith(bannedPrefix)), `tarball must exclude ${bannedPrefix}`);
  }
});

test('T6 signature hook: failing or required-but-absent verification refuses before any write', async () => {
  const src = tmp('silka-tpl-src-');
  const registry = path.join(tmp('silka-tpl-reg-'), 'registry');
  writeSource(src);
  await publishTemplate(src, registry, { actor: 'tester' });

  const target = path.join(tmp('silka-tpl-target-'), 'app');
  await rejectsCode(
    () => installTemplate(registry, 'web-app', '1.2.0', target, { signature: 'fake', verifySignature: () => false }),
    'E_SIGNATURE',
  );
  assert.equal(fs.existsSync(target), false, 'refused install creates nothing');
  await rejectsCode(
    () => installTemplate(registry, 'web-app', '1.2.0', target, { requireSignature: true }),
    'E_SIGNATURE',
  );
  assert.equal(fs.existsSync(target), false);

  let seen = null;
  const ok = await installTemplate(registry, 'web-app', '1.2.0', target, {
    signature: 'fake-sig',
    verifySignature: (manifest, signature) => { seen = { manifest, signature }; return true; },
  });
  assert.equal(ok.alreadyInstalled, false);
  assert.equal(seen.signature, 'fake-sig');
  assert.equal(seen.manifest.name, 'web-app');
  assert.equal(seen.manifest.version, '1.2.0');
});

test('CLI template publish/install/list roundtrip', async () => {
  const src = tmp('silka-tpl-src-');
  const registry = path.join(tmp('silka-tpl-reg-'), 'registry');
  const target = path.join(tmp('silka-tpl-target-'), 'app');
  writeSource(src);
  const cli = path.join(ROOT, 'src', 'silka', 'cli.mjs');
  const run = (args) => {
    const r = spawnSync(process.execPath, [cli, 'template', ...args], { encoding: 'utf8', timeout: 60_000 });
    assert.equal(r.status, 0, `template ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout;
  };
  const published = JSON.parse(run(['publish', src, '--registry', registry, '--actor', 'cli-tester']));
  assert.equal(published.name, 'web-app');
  assert.match(run(['list', '--registry', registry]), /web-app/);
  run(['install', 'web-app', '--registry', registry, '--target', target]);
  assert.equal(readRecipe(target).recipe.ports, 5);
});

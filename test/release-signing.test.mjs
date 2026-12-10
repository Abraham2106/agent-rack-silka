// RELEASE SIGNING (MISSION §7.15 signing slice): Ed25519 over the canonical
// manifest (without its signature block) using node:crypto only. Keys are
// generated in-test into temp dirs; no network, no passphrase-protected keys
// (unsupported this slice), no real ~/.ssh or ~/.config/silka access.
// Precedence asserted here: install authenticates the manifest signature
// BEFORE hash checks (a tampered manifest field -> E_SIGNATURE), then hashes
// authorize template/skill bytes (tampered template.json with an intact
// manifest -> E_HASH_MISMATCH), and every refusal happens before any write.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readRecipe } from '../src/silka/tasks/recipe.mjs';
import {
  addKey,
  fingerprintOfPublicKey,
  generateKeypair,
  loadKeyring,
  publicKeyFromPrivate,
  revokeKey,
  signManifest,
  validateKeyring,
  verifyManifestSignature,
} from '../src/silka/release-signing.mjs';
import { installTemplate, publishTemplate, signPublishedTemplate, templateCommand } from '../src/silka/templates.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const NOW = '2026-01-01T00:00:00.000Z';

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function skillText(body = 'Guide body.') {
  return `---\nrole: implementer\nscope: src/\n---\n${body}\n`;
}

function writeSource(dir, { name = 'web-app', version = '1.2.0', ports = 5 } = {}) {
  const skillDir = path.join(dir, '.silka', 'skills', 'implementer');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'guide.md'), skillText());
  fs.writeFileSync(path.join(dir, 'silka-template.json'), `${JSON.stringify({
    schema: 1,
    name,
    version,
    description: 'Web app starter.',
    recipe: { setup: { win: 'npm ci', posix: 'npm ci' }, ports, run: { dev: 'npm run dev' } },
    routing: { version: 1, rules: { implementar: { media: { agent: 'codex', models: ['gpt-x'] } } } },
    skills: [{ path: '.silka/skills/implementer/guide.md' }],
    requires: { engines: { node: '>=20' }, agents: ['codex'] },
  }, null, 2)}\n`);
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

async function rejectsWith(fn, code, reason) {
  await assert.rejects(async () => { await fn(); }, (err) => {
    assert.equal(err?.code, code, `expected ${code}, got ${err?.code}: ${err?.message}`);
    if (reason) assert.equal(err?.reason, reason, `expected reason ${reason}, got ${err?.reason}`);
    return true;
  });
}

function throwsCode(fn, code) {
  assert.throws(fn, (err) => err?.code === code, `expected ${code}`);
}

function manifestAt(registry, name = 'web-app', version = '1.2.0') {
  return JSON.parse(fs.readFileSync(path.join(registry, name, version, 'manifest.json'), 'utf8'));
}

test('unit: keypair PEM round-trip, stable DER fingerprint, sign/verify typed errors', () => {
  const a = generateKeypair();
  const b = generateKeypair();
  assert.match(a.privateKeyPem, /^-----BEGIN PRIVATE KEY-----/);
  assert.match(a.publicKeyPem, /^-----BEGIN PUBLIC KEY-----/);
  // Encodings round-trip through node:crypto and re-export identically.
  const reparsed = createPublicKey(a.publicKeyPem);
  assert.equal(reparsed.asymmetricKeyType, 'ed25519');
  assert.equal(createPrivateKey(a.privateKeyPem).asymmetricKeyType, 'ed25519');
  const fpA = fingerprintOfPublicKey(a.publicKeyPem);
  const fpB = fingerprintOfPublicKey(b.publicKeyPem);
  assert.match(fpA, /^[0-9a-f]{64}$/);
  assert.notEqual(fpA, fpB);
  assert.equal(fingerprintOfPublicKey(reparsed.export({ type: 'spki', format: 'pem' })), fpA, 'fingerprint stable across load/re-export');
  assert.equal(fingerprintOfPublicKey(publicKeyFromPrivate(a.privateKeyPem)), fpA);

  // Passphrase-protected keys are unsupported this slice: signing refuses E_INPUT.
  const encrypted = generateKeyPairSync('ed25519', { passphrase: 'test-pass', cipher: 'aes-256-cbc' });
  const encryptedPem = encrypted.privateKey.export({ type: 'pkcs8', format: 'pem', passphrase: 'test-pass', cipher: 'aes-256-cbc' });
  throwsCode(() => signManifest({ schema: 1 }, encryptedPem, fpA), 'E_INPUT');

  const ringPath = path.join(tmp('silka-ring-'), 'ring.json');
  const ring = addKey(ringPath, a.publicKeyPem, { now: NOW });
  assert.deepEqual(ring.keys.map((k) => k.fingerprint), [fpA]);
  assert.equal(ring.keys[0].addedAt, NOW);
  // Rotation-safe: adding a second key appends; re-adding the first is idempotent.
  addKey(ringPath, b.publicKeyPem, { now: NOW });
  const again = addKey(ringPath, a.publicKeyPem, { now: NOW });
  assert.deepEqual(again.keys.map((k) => k.fingerprint), [fpA, fpB]);
  assert.deepEqual(loadKeyring(ringPath).keys.map((k) => k.fingerprint), [fpA, fpB]);

  const manifest = { schema: 1, name: 'web-app', version: '1.2.0', templateSha256: 'a'.repeat(64), skills: {}, publishedAt: NOW, publisher: 't' };
  const block = signManifest(manifest, a.privateKeyPem, fpA);
  assert.deepEqual(Object.keys(block).sort(), ['alg', 'keyFingerprint', 'signature']);
  assert.equal(block.alg, 'ed25519');
  assert.equal(block.keyFingerprint, fpA);
  assert.deepEqual(verifyManifestSignature(manifest, block, loadKeyring(ringPath)), { keyFingerprint: fpA });
  // Re-signing a manifest that already carries a signature strips it first.
  const resigned = signManifest({ ...manifest, signature: block }, a.privateKeyPem, fpA);
  assert.deepEqual(verifyManifestSignature({ ...manifest, signature: resigned }, resigned, loadKeyring(ringPath)), { keyFingerprint: fpA });
  // Fingerprint may be derived when omitted; a mismatched one refuses.
  assert.equal(signManifest(manifest, a.privateKeyPem).keyFingerprint, fpA);
  throwsCode(() => signManifest(manifest, a.privateKeyPem, fpB), 'E_INPUT');
  throwsCode(() => signManifest(manifest, a.publicKeyPem, fpA), 'E_INPUT');

  throwsCode(() => verifyManifestSignature(manifest, { ...block, alg: 'rsa' }, loadKeyring(ringPath)), 'E_SIGNATURE');
  try { verifyManifestSignature(manifest, { ...block, alg: 'rsa' }, loadKeyring(ringPath)); assert.fail('must throw'); }
  catch (err) { assert.equal(err.reason, 'alg-mismatch'); }

  // Keyring validation: closed keys, duplicate fingerprint, fingerprint lies.
  const dup = { schema: 1, keys: [ring.keys[0], ring.keys[0]] };
  throwsCode(() => validateKeyring(dup), 'E_INPUT');
  throwsCode(() => validateKeyring({ schema: 1, keys: [], extra: 1 }), 'E_INPUT');
  throwsCode(() => validateKeyring({ schema: 1, keys: [{ ...ring.keys[0], bogus: 1 }] }), 'E_INPUT');
  throwsCode(() => validateKeyring({ schema: 1, keys: [{ ...ring.keys[0], fingerprint: fpB }] }), 'E_INPUT');
  const dupPath = path.join(tmp('silka-ringdup-'), 'ring.json');
  fs.mkdirSync(path.dirname(dupPath), { recursive: true });
  fs.writeFileSync(dupPath, `${JSON.stringify(dup, null, 2)}\n`);
  throwsCode(() => loadKeyring(dupPath), 'E_INPUT');
  throwsCode(() => loadKeyring(path.join(tmp('silka-ringnone-'), 'nope.json')), 'E_NOT_FOUND');
});

test('T1 roundtrip: publish with signingKey, install --require-signature verifies; tampered skill still hash-refused', async () => {
  const kp = generateKeypair();
  const fp = fingerprintOfPublicKey(kp.publicKeyPem);
  const ringPath = path.join(tmp('silka-ring-'), 'ring.json');
  addKey(ringPath, kp.publicKeyPem, { now: NOW });
  const ring = loadKeyring(ringPath);

  const src = tmp('silka-sign-src-');
  const registry = path.join(tmp('silka-sign-reg-'), 'registry');
  const target = path.join(tmp('silka-sign-target-'), 'app');
  writeSource(src);
  const published = publishTemplate(src, registry, { actor: 'tester', now: () => NOW, signingKey: { privateKeyPem: kp.privateKeyPem, fingerprint: fp } });
  assert.equal(published.manifest.signature.alg, 'ed25519');
  assert.equal(published.manifest.signature.keyFingerprint, fp);
  assert.deepEqual(verifyManifestSignature(published.manifest, published.manifest.signature, ring), { keyFingerprint: fp });

  const ok = await installTemplate(registry, 'web-app', '1.2.0', target, { keyring: ring, requireSignature: true });
  assert.equal(ok.alreadyInstalled, false);
  assert.equal(ok.signatureKeyFingerprint, fp);
  assert.equal(readRecipe(target).recipe.ports, 5);
  assert.equal(sha256(fs.readFileSync(path.join(target, '.silka/skills/implementer/guide.md'))), manifestAt(registry).skills['.silka/skills/implementer/guide.md']);

  // Signed manifest present -> verification is mandatory even without requireSignature.
  const target2 = path.join(tmp('silka-sign-target-'), 'app2');
  await rejectsWith(() => installTemplate(registry, 'web-app', '1.2.0', target2), 'E_SIGNATURE');
  assert.equal(fs.existsSync(target2), false);
  const ok2 = await installTemplate(registry, 'web-app', '1.2.0', target2, { keyring: ring });
  assert.equal(ok2.alreadyInstalled, false);

  // Without requireSignature, with keyring: signature passes, hash path still refuses tampering.
  const skillFile = path.join(registry, 'web-app', '1.2.0', 'skills', 'implementer', 'guide.md');
  const tampered = Buffer.from(fs.readFileSync(skillFile));
  tampered[0] ^= 0xff;
  fs.writeFileSync(skillFile, tampered);
  const target3 = path.join(tmp('silka-sign-target-'), 'app3');
  await rejectsWith(() => installTemplate(registry, 'web-app', '1.2.0', target3, { keyring: ring }), 'E_HASH_MISMATCH');
  assert.equal(fs.existsSync(target3), false);
});

test('T2 forgery: unknown signer, flipped signature byte, tampered manifest/template all refuse zero writes', async () => {
  const a = generateKeypair();
  const b = generateKeypair();
  const fpA = fingerprintOfPublicKey(a.publicKeyPem);
  const ringBPath = path.join(tmp('silka-ringB-'), 'ring.json');
  addKey(ringBPath, b.publicKeyPem, { now: NOW });
  const ringB = loadKeyring(ringBPath);

  const src = tmp('silka-sign-src-');
  const registry = path.join(tmp('silka-sign-reg-'), 'registry');
  const target = path.join(tmp('silka-sign-target-'), 'app');
  writeSource(src);
  publishTemplate(src, registry, { actor: 'tester', now: () => NOW, signingKey: { privateKeyPem: a.privateKeyPem, fingerprint: fpA } });
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'keep.txt'), 'sentinel\n');
  const before = snapshot(target);

  // Keyring contains only B: A-signed manifest is unknown-key refused.
  await rejectsWith(() => installTemplate(registry, 'web-app', '1.2.0', target, { keyring: ringB, requireSignature: true }), 'E_SIGNATURE', 'unknown-key');
  assert.deepEqual(snapshot(target), before);

  const entry = path.join(registry, 'web-app', '1.2.0');
  const manifestFile = path.join(entry, 'manifest.json');
  const pristine = fs.readFileSync(manifestFile, 'utf8');

  // One flipped byte in the signature itself.
  const flipped = JSON.parse(pristine);
  const sigBytes = Buffer.from(flipped.signature.signature, 'base64');
  sigBytes[0] ^= 0xff;
  flipped.signature = { ...flipped.signature, signature: sigBytes.toString('base64') };
  fs.writeFileSync(manifestFile, `${JSON.stringify(flipped, null, 2)}\n`);
  const ringAPath = path.join(tmp('silka-ringA-'), 'ring.json');
  addKey(ringAPath, a.publicKeyPem, { now: NOW });
  await rejectsWith(() => installTemplate(registry, 'web-app', '1.2.0', target, { keyring: loadKeyring(ringAPath), requireSignature: true }), 'E_SIGNATURE', 'bad-signature');
  assert.deepEqual(snapshot(target), before);

  // Tampered manifest field (publisher): signature precedence -> E_SIGNATURE, not hash error.
  const tamperedManifest = JSON.parse(pristine);
  tamperedManifest.publisher = 'attacker';
  fs.writeFileSync(manifestFile, `${JSON.stringify(tamperedManifest, null, 2)}\n`);
  await rejectsWith(() => installTemplate(registry, 'web-app', '1.2.0', target, { keyring: loadKeyring(ringAPath), requireSignature: true }), 'E_SIGNATURE', 'bad-signature');
  assert.deepEqual(snapshot(target), before);
  fs.writeFileSync(manifestFile, pristine);

  // Tampered template content with intact manifest: signature still verifies over
  // the manifest, then the hash path refuses -> E_HASH_MISMATCH.
  const templateFile = path.join(entry, 'template.json');
  const template = JSON.parse(fs.readFileSync(templateFile, 'utf8'));
  template.description = 'Tampered description.';
  fs.writeFileSync(templateFile, `${JSON.stringify(template, null, 2)}\n`);
  await rejectsWith(() => installTemplate(registry, 'web-app', '1.2.0', target, { keyring: loadKeyring(ringAPath), requireSignature: true }), 'E_HASH_MISMATCH');
  assert.deepEqual(snapshot(target), before);
});

test('T3 revocation: install works before revokeKey, revoked key never verifies', async () => {
  const kp = generateKeypair();
  const fp = fingerprintOfPublicKey(kp.publicKeyPem);
  const ringPath = path.join(tmp('silka-ring-'), 'ring.json');
  addKey(ringPath, kp.publicKeyPem, { now: NOW });

  const src = tmp('silka-sign-src-');
  const registry = path.join(tmp('silka-sign-reg-'), 'registry');
  writeSource(src);
  publishTemplate(src, registry, { actor: 'tester', now: () => NOW, signingKey: { privateKeyPem: kp.privateKeyPem, fingerprint: fp } });

  const target1 = path.join(tmp('silka-sign-target-'), 'app1');
  const ok = await installTemplate(registry, 'web-app', '1.2.0', target1, { keyring: loadKeyring(ringPath), requireSignature: true });
  assert.equal(ok.alreadyInstalled, false);

  const revoked = revokeKey(ringPath, fp);
  assert.equal(revoked.keys[0].revoked, true);
  // Re-adding a revoked key must not silently un-revoke it.
  assert.equal(addKey(ringPath, kp.publicKeyPem, { now: NOW }).keys[0].revoked, true);
  throwsCode(() => verifyManifestSignature(manifestAt(registry), manifestAt(registry).signature, loadKeyring(ringPath)), 'E_SIGNATURE');

  const target2 = path.join(tmp('silka-sign-target-'), 'app2');
  await rejectsWith(() => installTemplate(registry, 'web-app', '1.2.0', target2, { keyring: loadKeyring(ringPath), requireSignature: true }), 'E_SIGNATURE', 'revoked-key');
  assert.equal(fs.existsSync(target2), false);
});

test('T4 wrong-key publish: hashes match but signer absent from ring refuses', async () => {
  const signer = generateKeypair();
  const other = generateKeypair();
  const ringPath = path.join(tmp('silka-ring-'), 'ring.json');
  addKey(ringPath, other.publicKeyPem, { now: NOW });

  const src = tmp('silka-sign-src-');
  const registry = path.join(tmp('silka-sign-reg-'), 'registry');
  const target = path.join(tmp('silka-sign-target-'), 'app');
  writeSource(src);
  publishTemplate(src, registry, { actor: 'tester', now: () => NOW, signingKey: { privateKeyPem: signer.privateKeyPem } });
  // Sanity: hash-only content is intact (signature stripped would install) — refusal is the signature, not hashes.
  const stripped = manifestAt(registry);
  delete stripped.signature;
  assert.equal(stripped.templateSha256.length, 64);
  await rejectsWith(() => installTemplate(registry, 'web-app', '1.2.0', target, { keyring: loadKeyring(ringPath), requireSignature: true }), 'E_SIGNATURE', 'unknown-key');
  assert.equal(fs.existsSync(target), false);
});

test('T5 CLI: keygen writes parseable PEMs with stable fingerprint, sign attaches, install verifies, missing key is typed and writes nothing', async () => {
  const cli = path.join(ROOT, 'src', 'silka', 'cli.mjs');
  const run = (args) => spawnSync(process.execPath, [cli, 'template', ...args], { encoding: 'utf8', timeout: 60_000 });
  const runOk = (args) => {
    const r = run(args);
    assert.equal(r.status, 0, `template ${args.join(' ')} failed: ${r.stderr}`);
    return r.stdout;
  };

  const keyDir = path.join(tmp('silka-keys-'), 'keys');
  const keygenOut = JSON.parse(runOk(['keygen', '--out', keyDir]));
  const privPath = path.join(keyDir, 'signing-private.pem');
  const pubPath = path.join(keyDir, 'signing-public.pem');
  assert.match(fs.readFileSync(privPath, 'utf8'), /^-----BEGIN PRIVATE KEY-----/);
  assert.match(fs.readFileSync(pubPath, 'utf8'), /^-----BEGIN PUBLIC KEY-----/);
  const fp = fingerprintOfPublicKey(fs.readFileSync(pubPath, 'utf8'));
  assert.equal(keygenOut.fingerprint, fp);
  assert.equal(fingerprintOfPublicKey(publicKeyFromPrivate(fs.readFileSync(privPath, 'utf8'))), fp, 'fingerprint stable across load');
  // keygen refuses to overwrite existing key material.
  assert.notEqual(run(['keygen', '--out', keyDir]).status, 0);

  const src = tmp('silka-sign-src-');
  const registry = path.join(tmp('silka-sign-reg-'), 'registry');
  const target = path.join(tmp('silka-sign-target-'), 'app');
  writeSource(src);
  runOk(['publish', src, '--registry', registry, '--actor', 'cli-tester']);
  const entry = path.join(registry, 'web-app', '1.2.0');
  const manifestFile = path.join(entry, 'manifest.json');
  const manifestBefore = fs.readFileSync(manifestFile);

  // Missing key file: typed E_NOT_FOUND at library level, manifest byte-identical.
  await rejectsWith(() => templateCommand(['sign', entry, '--key', path.join(keyDir, 'missing.pem')], ROOT), 'E_NOT_FOUND');
  assert.deepEqual(fs.readFileSync(manifestFile), manifestBefore);

  const ringPath = path.join(tmp('silka-ring-'), 'ring.json');
  const signOut = JSON.parse(runOk(['sign', entry, '--key', privPath, '--keyring', ringPath]));
  assert.equal(signOut.manifest.signature.keyFingerprint, fp);
  assert.deepEqual(manifestAt(registry).signature, signOut.manifest.signature);
  assert.deepEqual(loadKeyring(ringPath).keys.map((k) => k.fingerprint), [fp]);

  // Library-level sign on a fresh unsigned entry agrees with the CLI attachment.
  assert.equal(signPublishedTemplate(entry, fs.readFileSync(privPath, 'utf8')).signature.keyFingerprint, fp);

  runOk(['install', 'web-app@1.2.0', '--registry', registry, '--target', target, '--keyring', ringPath, '--require-signature']);
  assert.equal(readRecipe(target).recipe.ports, 5);

  // CLI install without keyring on a signed manifest fails closed, zero writes.
  const target2 = path.join(tmp('silka-sign-target-'), 'app2');
  const refused = run(['install', 'web-app@1.2.0', '--registry', registry, '--target', target2, '--require-signature']);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /signature/i);
  assert.equal(fs.existsSync(target2), false);
});

test('T6 regression: unsigned hash-only installs unchanged; legacy verifySignature hook still honored', async () => {
  const src = tmp('silka-sign-src-');
  const registry = path.join(tmp('silka-sign-reg-'), 'registry');
  const target = path.join(tmp('silka-sign-target-'), 'app');
  writeSource(src);
  const published = publishTemplate(src, registry, { actor: 'tester', now: () => NOW });
  assert.equal('signature' in published.manifest, false);
  const ok = await installTemplate(registry, 'web-app', '1.2.0', target);
  assert.equal(ok.alreadyInstalled, false);
  assert.equal(ok.signatureKeyFingerprint, null);
  assert.equal(readRecipe(target).recipe.ports, 5);

  const target2 = path.join(tmp('silka-sign-target-'), 'app2');
  await rejectsWith(() => installTemplate(registry, 'web-app', '1.2.0', target2, { requireSignature: true }), 'E_SIGNATURE');
  assert.equal(fs.existsSync(target2), false);
  await rejectsWith(
    () => installTemplate(registry, 'web-app', '1.2.0', target2, { signature: 'fake', verifySignature: () => false }),
    'E_SIGNATURE',
  );
  assert.equal(fs.existsSync(target2), false);
  const hooked = await installTemplate(registry, 'web-app', '1.2.0', target2, { signature: 'fake-sig', verifySignature: () => true });
  assert.equal(hooked.alreadyInstalled, false);

  // Invalid signingKey refuses before the registry directory is created.
  const badRegistry = path.join(tmp('silka-sign-badreg-'), 'registry');
  const kp = generateKeypair();
  throwsCode(() => publishTemplate(src, badRegistry, { signingKey: { privateKeyPem: kp.privateKeyPem, fingerprint: '0'.repeat(64) } }), 'E_INPUT');
  assert.equal(fs.existsSync(badRegistry), false);
});

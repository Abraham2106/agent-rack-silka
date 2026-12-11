// Release signing (MISSION §7.15 signing slice): Ed25519 signatures over the
// canonical manifest using only node:crypto. The signing payload is the
// canonical JSON of the manifest WITHOUT its `signature` field — the exact
// canonicalization shared as `canonicalJson` from the leaf
// canonical-json.mjs (one definition, imported here rather than replicated,
// so publish/install and sign/verify can never drift apart; templates.mjs
// re-exports it). A key's fingerprint is the sha256 hex
// of its DER-encoded SPKI public key. Keyrings are plain operator-controlled
// JSON files ({schema:1, keys:[...]}); there is no key server and no invented
// keystore. Passphrase-protected private keys are NOT supported in this
// slice: node:crypto would need the passphrase supplied through an API this
// slice deliberately does not invent, so an encrypted PEM refuses E_INPUT.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson } from './canonical-json.mjs';
import { writeAtomic } from './lock.mjs';

export const MAX_KEYRING_BYTES = 1024 * 1024;
export const MAX_KEYRING_KEYS = 1024;

const FINGERPRINT_RE = /^[0-9a-f]{64}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const RING_KEYS = new Set(['schema', 'keys']);
const ENTRY_KEYS = new Set(['fingerprint', 'publicKey', 'addedAt', 'revoked']);
const BLOCK_KEYS = new Set(['alg', 'keyFingerprint', 'signature']);

const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code }, extra);
const input = (message) => fail('E_INPUT', message);
const sigFail = (reason, message, extra = {}) => fail('E_SIGNATURE', message, { reason, ...extra });

function nowIso(now) {
  const value = typeof now === 'function' ? now() : now;
  const parsed = value instanceof Date ? value.getTime()
    : typeof value === 'number' ? value
    : value !== undefined ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString();
}

function parsePublicKey(pem) {
  if (typeof pem !== 'string' || !pem.trim()) throw input('Public key must be a non-empty PEM string.');
  let key;
  try {
    key = createPublicKey(pem);
  } catch {
    throw input('Public key is not a parseable PEM.');
  }
  if (key.asymmetricKeyType !== 'ed25519') throw input(`Public key must be Ed25519 (got ${key.asymmetricKeyType}).`);
  return key;
}

function parsePrivateKey(pem) {
  if (typeof pem !== 'string' || !pem.trim()) throw input('Private key must be a non-empty PEM string.');
  let key;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw input('Private key is not a parseable PEM (passphrase-protected keys are unsupported in this slice).');
  }
  if (key.asymmetricKeyType !== 'ed25519') throw input(`Private key must be Ed25519 (got ${key.asymmetricKeyType}).`);
  return key;
}

/** Generate an Ed25519 keypair as PEM strings (SPKI public, PKCS#8 private). */
export function generateKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

/** sha256 hex of the DER-encoded SPKI public key — the key's identity. */
export function fingerprintOfPublicKey(publicKeyPem) {
  const der = parsePublicKey(publicKeyPem).export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(der).digest('hex');
}

/** Derive the canonical SPKI PEM public key belonging to a private key PEM. */
export function publicKeyFromPrivate(privateKeyPem) {
  return createPublicKey(parsePrivateKey(privateKeyPem)).export({ type: 'spki', format: 'pem' });
}

/**
 * Validate a parsed keyring object strictly (closed keys at both levels,
 * duplicate fingerprints and fingerprints that do not match their public
 * key are E_INPUT). Returns a deep clone; never mutates the input.
 */
export function validateKeyring(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw input('Keyring must be a JSON object.');
  for (const key of Object.keys(raw)) {
    if (!RING_KEYS.has(key)) throw input(`Keyring: unknown top-level key "${key}".`);
  }
  if (raw.schema !== 1) throw input('Keyring schema must be 1.');
  if (!Array.isArray(raw.keys) || raw.keys.length > MAX_KEYRING_KEYS) {
    throw input(`Keyring keys must be an array of at most ${MAX_KEYRING_KEYS} entries.`);
  }
  const seen = new Set();
  const keys = raw.keys.map((entry, i) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw input(`Keyring entry ${i} must be an object.`);
    for (const key of Object.keys(entry)) {
      if (!ENTRY_KEYS.has(key)) throw input(`Keyring entry ${i}: unknown key "${key}".`);
    }
    if (typeof entry.fingerprint !== 'string' || !FINGERPRINT_RE.test(entry.fingerprint)) {
      throw input(`Keyring entry ${i}: fingerprint must be 64 lowercase hex chars.`);
    }
    if (seen.has(entry.fingerprint)) throw input(`Keyring: duplicate fingerprint ${entry.fingerprint}.`);
    seen.add(entry.fingerprint);
    if (typeof entry.publicKey !== 'string' || !entry.publicKey.trim()) throw input(`Keyring entry ${i}: publicKey must be a PEM string.`);
    const derived = fingerprintOfPublicKey(entry.publicKey);
    if (derived !== entry.fingerprint) throw input(`Keyring entry ${i}: fingerprint does not match its public key.`);
    if (typeof entry.addedAt !== 'string' || !entry.addedAt.trim() || !Number.isFinite(Date.parse(entry.addedAt))) {
      throw input(`Keyring entry ${i}: addedAt must be an ISO timestamp string.`);
    }
    if (entry.revoked !== undefined && typeof entry.revoked !== 'boolean') {
      throw input(`Keyring entry ${i}: revoked must be a boolean when present.`);
    }
    const out = { fingerprint: entry.fingerprint, publicKey: entry.publicKey, addedAt: entry.addedAt };
    if (entry.revoked !== undefined) out.revoked = entry.revoked;
    return out;
  });
  return { schema: 1, keys };
}

/** Load and validate a keyring JSON file. Missing file is E_NOT_FOUND. */
export function loadKeyring(file) {
  if (typeof file !== 'string' || !file) throw input('loadKeyring requires a keyring file path.');
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (err) {
    if (err?.code === 'ENOENT') throw fail('E_NOT_FOUND', `Keyring file not found: ${file}`);
    throw err;
  }
  if (bytes.length > MAX_KEYRING_BYTES) throw input(`Keyring exceeds ${MAX_KEYRING_BYTES} bytes: ${file}`);
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch (err) {
    throw input(`Invalid JSON in keyring ${file}: ${err.message}`);
  }
  return validateKeyring(parsed);
}

function writeKeyring(file, ring) {
  writeAtomic(path.resolve(file), `${JSON.stringify(validateKeyring(ring), null, 2)}\n`);
}

/**
 * Add a public key to the keyring file at `file` (created when absent).
 * Rotation-safe: other entries are preserved, re-adding a present key is a
 * no-op (in particular it never un-revokes a revoked key). Returns the ring.
 */
export function addKey(file, publicKeyPem, { now } = {}) {
  if (typeof file !== 'string' || !file) throw input('addKey requires a keyring file path.');
  const canonical = parsePublicKey(publicKeyPem).export({ type: 'spki', format: 'pem' });
  const fingerprint = fingerprintOfPublicKey(canonical);
  let ring;
  try {
    ring = loadKeyring(file);
  } catch (err) {
    if (err?.code !== 'E_NOT_FOUND') throw err;
    ring = { schema: 1, keys: [] };
  }
  if (ring.keys.some((k) => k.fingerprint === fingerprint)) return ring;
  ring.keys.push({ fingerprint, publicKey: canonical, addedAt: nowIso(now) });
  writeKeyring(file, ring);
  return validateKeyring(ring);
}

/** Mark a key revoked in the keyring file. Revoked keys never verify. */
export function revokeKey(file, fingerprint) {
  if (typeof fingerprint !== 'string' || !FINGERPRINT_RE.test(fingerprint)) {
    throw input('revokeKey requires a 64-hex fingerprint.');
  }
  const ring = loadKeyring(file);
  const entry = ring.keys.find((k) => k.fingerprint === fingerprint);
  if (!entry) throw fail('E_NOT_FOUND', `Keyring has no key with fingerprint ${fingerprint}.`);
  entry.revoked = true;
  writeKeyring(file, ring);
  return validateKeyring(ring);
}

/** Manifest copy without its signature block — the exact signing payload. */
function unsignedManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw input('Manifest must be a JSON object.');
  const { signature: _ignored, ...rest } = manifest;
  return rest;
}

function signingPayload(manifest) {
  return Buffer.from(canonicalJson(unsignedManifest(manifest)), 'utf8');
}

/**
 * Sign a manifest with an Ed25519 private key PEM. The payload is the
 * canonical JSON of the manifest without any `signature` field. When
 * `fingerprint` is omitted it is derived from the private key; when supplied
 * it must match the derivation, else E_INPUT. Returns the signature block
 * {alg:'ed25519', keyFingerprint, signature:<base64>}.
 */
export function signManifest(manifest, privateKeyPem, fingerprint) {
  const privateKey = parsePrivateKey(privateKeyPem);
  const derived = fingerprintOfPublicKey(createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }));
  if (fingerprint !== undefined && fingerprint !== null) {
    if (typeof fingerprint !== 'string' || !FINGERPRINT_RE.test(fingerprint)) {
      throw input('signManifest fingerprint must be 64 lowercase hex chars.');
    }
    if (fingerprint !== derived) throw input('signManifest fingerprint does not match the private key.');
  }
  const signature = sign(null, signingPayload(manifest), privateKey);
  return { alg: 'ed25519', keyFingerprint: derived, signature: signature.toString('base64') };
}

/**
 * Verify a manifest signature block against a keyring object (validate it
 * with loadKeyring/validateKeyring first, or pass a file-loaded ring).
 * Returns {keyFingerprint} on success. Every refusal is E_SIGNATURE with a
 * `reason`: 'alg-mismatch', 'malformed-signature', 'malformed-keyring',
 * 'unknown-key', 'revoked-key', or 'bad-signature'.
 */
export function verifyManifestSignature(manifest, signatureBlock, keyring) {
  if (!signatureBlock || typeof signatureBlock !== 'object' || Array.isArray(signatureBlock)) {
    throw sigFail('malformed-signature', 'Signature block must be an object.');
  }
  for (const key of Object.keys(signatureBlock)) {
    if (!BLOCK_KEYS.has(key)) throw sigFail('malformed-signature', `Signature block: unknown key "${key}".`);
  }
  if (signatureBlock.alg !== 'ed25519') {
    throw sigFail('alg-mismatch', `Unsupported signature alg: ${JSON.stringify(signatureBlock.alg)} (expected "ed25519").`);
  }
  const { keyFingerprint, signature } = signatureBlock;
  if (typeof keyFingerprint !== 'string' || !FINGERPRINT_RE.test(keyFingerprint)) {
    throw sigFail('malformed-signature', 'Signature block keyFingerprint must be 64 lowercase hex chars.');
  }
  if (typeof signature !== 'string' || !BASE64_RE.test(signature)) {
    throw sigFail('bad-signature', 'Signature block signature must be base64.');
  }
  const sigBytes = Buffer.from(signature, 'base64');
  if (sigBytes.length !== 64 || sigBytes.toString('base64') !== signature) {
    throw sigFail('bad-signature', 'Signature block signature is not a canonical 64-byte Ed25519 signature.');
  }
  let ring;
  try {
    ring = validateKeyring(keyring);
  } catch (err) {
    throw sigFail('malformed-keyring', `Keyring is invalid: ${err?.message ?? String(err)}`);
  }
  const entry = ring.keys.find((k) => k.fingerprint === keyFingerprint);
  if (!entry) throw sigFail('unknown-key', `No keyring key matches fingerprint ${keyFingerprint}.`, { keyFingerprint });
  if (entry.revoked) throw sigFail('revoked-key', `Keyring key ${keyFingerprint} is revoked.`, { keyFingerprint });
  let publicKey;
  try {
    publicKey = parsePublicKey(entry.publicKey);
  } catch (err) {
    throw sigFail('malformed-keyring', `Keyring key ${keyFingerprint} is unusable: ${err?.message ?? String(err)}`, { keyFingerprint });
  }
  let ok = false;
  try {
    ok = verify(null, signingPayload(manifest), publicKey, sigBytes);
  } catch {
    ok = false;
  }
  if (!ok) throw sigFail('bad-signature', `Signature by ${keyFingerprint} does not match this manifest.`, { keyFingerprint });
  return { keyFingerprint };
}

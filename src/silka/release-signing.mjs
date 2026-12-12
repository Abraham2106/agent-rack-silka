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

/**
 * @typedef {Error & { code: string, [key: string]: unknown }} CodedError
 * @typedef {{ fingerprint: string, publicKey: string, addedAt: string, revoked?: boolean }} KeyringEntry
 * @typedef {{ schema: number, keys: KeyringEntry[] }} Keyring
 * @typedef {{ alg: string, keyFingerprint: string, signature: string }} SignatureBlock
 */

/**
 * @param {string} code
 * @param {string} message
 * @param {Record<string, unknown>} [extra]
 * @returns {CodedError}
 */
const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code }, extra);
/**
 * @param {string} message
 * @returns {CodedError}
 */
const input = (message) => fail('E_INPUT', message);
/**
 * @param {string} reason
 * @param {string} message
 * @param {Record<string, unknown>} [extra]
 * @returns {CodedError}
 */
const sigFail = (reason, message, extra = {}) => fail('E_SIGNATURE', message, { reason, ...extra });

/**
 * @param {unknown} now
 * @returns {string}
 */
function nowIso(now) {
  const value = typeof now === 'function' ? /** @type {() => unknown} */ (now)() : now;
  const parsed = value instanceof Date ? value.getTime()
    : typeof value === 'number' ? value
    : value !== undefined ? Date.parse(String(value)) : NaN;
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString();
}

/**
 * @param {string} pem
 * @returns {import('node:crypto').KeyObject}
 */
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

/**
 * @param {string} pem
 * @returns {import('node:crypto').KeyObject}
 */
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

/**
 * Generate an Ed25519 keypair as PEM strings (SPKI public, PKCS#8 private).
 * @returns {{ publicKeyPem: string, privateKeyPem: string }}
 */
export function generateKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: /** @type {string} */ (publicKey.export({ type: 'spki', format: 'pem' })),
    privateKeyPem: /** @type {string} */ (privateKey.export({ type: 'pkcs8', format: 'pem' })),
  };
}

/**
 * sha256 hex of the DER-encoded SPKI public key — the key's identity.
 * @param {string} publicKeyPem
 * @returns {string}
 */
export function fingerprintOfPublicKey(publicKeyPem) {
  const der = parsePublicKey(publicKeyPem).export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(der).digest('hex');
}

/**
 * Derive the canonical SPKI PEM public key belonging to a private key PEM.
 * @param {string} privateKeyPem
 * @returns {string}
 */
export function publicKeyFromPrivate(privateKeyPem) {
  return /** @type {string} */ (createPublicKey(parsePrivateKey(privateKeyPem)).export({ type: 'spki', format: 'pem' }));
}

/**
 * Validate a parsed keyring object strictly (closed keys at both levels,
 * duplicate fingerprints and fingerprints that do not match their public
 * key are E_INPUT). Returns a deep clone; never mutates the input.
 * @param {unknown} raw
 * @returns {Keyring}
 */
export function validateKeyring(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw input('Keyring must be a JSON object.');
  const ring = /** @type {{ schema?: unknown, keys?: unknown }} */ (raw);
  for (const key of Object.keys(ring)) {
    if (!RING_KEYS.has(key)) throw input(`Keyring: unknown top-level key "${key}".`);
  }
  if (ring.schema !== 1) throw input('Keyring schema must be 1.');
  if (!Array.isArray(ring.keys) || ring.keys.length > MAX_KEYRING_KEYS) {
    throw input(`Keyring keys must be an array of at most ${MAX_KEYRING_KEYS} entries.`);
  }
  /** @type {Set<string>} */
  const seen = new Set();
  const keys = ring.keys.map((entry, i) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw input(`Keyring entry ${i} must be an object.`);
    const e = /** @type {{ fingerprint?: unknown, publicKey?: unknown, addedAt?: unknown, revoked?: unknown }} */ (entry);
    for (const key of Object.keys(e)) {
      if (!ENTRY_KEYS.has(key)) throw input(`Keyring entry ${i}: unknown key "${key}".`);
    }
    if (typeof e.fingerprint !== 'string' || !FINGERPRINT_RE.test(e.fingerprint)) {
      throw input(`Keyring entry ${i}: fingerprint must be 64 lowercase hex chars.`);
    }
    if (seen.has(e.fingerprint)) throw input(`Keyring: duplicate fingerprint ${e.fingerprint}.`);
    seen.add(e.fingerprint);
    if (typeof e.publicKey !== 'string' || !e.publicKey.trim()) throw input(`Keyring entry ${i}: publicKey must be a PEM string.`);
    const derived = fingerprintOfPublicKey(e.publicKey);
    if (derived !== e.fingerprint) throw input(`Keyring entry ${i}: fingerprint does not match its public key.`);
    if (typeof e.addedAt !== 'string' || !e.addedAt.trim() || !Number.isFinite(Date.parse(e.addedAt))) {
      throw input(`Keyring entry ${i}: addedAt must be an ISO timestamp string.`);
    }
    if (e.revoked !== undefined && typeof e.revoked !== 'boolean') {
      throw input(`Keyring entry ${i}: revoked must be a boolean when present.`);
    }
    /** @type {KeyringEntry} */
    const out = { fingerprint: e.fingerprint, publicKey: e.publicKey, addedAt: e.addedAt };
    if (e.revoked !== undefined) out.revoked = /** @type {boolean} */ (e.revoked);
    return out;
  });
  return { schema: 1, keys };
}

/**
 * Load and validate a keyring JSON file. Missing file is E_NOT_FOUND.
 * @param {string} file
 * @returns {Keyring}
 */
export function loadKeyring(file) {
  if (typeof file !== 'string' || !file) throw input('loadKeyring requires a keyring file path.');
  let bytes;
  try {
    bytes = fs.readFileSync(file);
  } catch (err) {
    const e = /** @type {{ code?: unknown, message?: unknown } | null | undefined} */ (err);
    if (e?.code === 'ENOENT') throw fail('E_NOT_FOUND', `Keyring file not found: ${file}`);
    throw err;
  }
  if (bytes.length > MAX_KEYRING_BYTES) throw input(`Keyring exceeds ${MAX_KEYRING_BYTES} bytes: ${file}`);
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch (err) {
    const e = /** @type {{ message?: unknown } | null | undefined} */ (err);
    throw input(`Invalid JSON in keyring ${file}: ${String(e?.message ?? err)}`);
  }
  return validateKeyring(parsed);
}

/**
 * @param {string} file
 * @param {unknown} ring
 * @returns {void}
 */
function writeKeyring(file, ring) {
  writeAtomic(path.resolve(file), `${JSON.stringify(validateKeyring(ring), null, 2)}\n`);
}

/**
 * Add a public key to the keyring file at `file` (created when absent).
 * Rotation-safe: other entries are preserved, re-adding a present key is a
 * no-op (in particular it never un-revokes a revoked key). Returns the ring.
 * @param {string} file
 * @param {string} publicKeyPem
 * @param {{ now?: unknown }} [opts]
 * @returns {Keyring}
 */
export function addKey(file, publicKeyPem, { now } = {}) {
  if (typeof file !== 'string' || !file) throw input('addKey requires a keyring file path.');
  const canonical = /** @type {string} */ (parsePublicKey(publicKeyPem).export({ type: 'spki', format: 'pem' }));
  const fingerprint = fingerprintOfPublicKey(canonical);
  /** @type {Keyring} */
  let ring;
  try {
    ring = loadKeyring(file);
  } catch (err) {
    const e = /** @type {{ code?: unknown } | null | undefined} */ (err);
    if (e?.code !== 'E_NOT_FOUND') throw err;
    ring = { schema: 1, keys: [] };
  }
  if (ring.keys.some((k) => k.fingerprint === fingerprint)) return ring;
  ring.keys.push({ fingerprint, publicKey: canonical, addedAt: nowIso(now) });
  writeKeyring(file, ring);
  return validateKeyring(ring);
}

/**
 * Mark a key revoked in the keyring file. Revoked keys never verify.
 * @param {string} file
 * @param {string} fingerprint
 * @returns {Keyring}
 */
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

/**
 * Manifest copy without its signature block — the exact signing payload.
 * @param {Record<string, unknown>} manifest
 * @returns {Record<string, unknown>}
 */
function unsignedManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) throw input('Manifest must be a JSON object.');
  const { signature: _ignored, ...rest } = manifest;
  return rest;
}

/**
 * @param {Record<string, unknown>} manifest
 * @returns {Buffer}
 */
function signingPayload(manifest) {
  return Buffer.from(canonicalJson(unsignedManifest(manifest)), 'utf8');
}

/**
 * Sign a manifest with an Ed25519 private key PEM. The payload is the
 * canonical JSON of the manifest without any `signature` field. When
 * `fingerprint` is omitted it is derived from the private key; when supplied
 * it must match the derivation, else E_INPUT. Returns the signature block
 * {alg:'ed25519', keyFingerprint, signature:<base64>}.
 * @param {Record<string, unknown>} manifest
 * @param {string} privateKeyPem
 * @param {string | null} [fingerprint]
 * @returns {SignatureBlock}
 */
export function signManifest(manifest, privateKeyPem, fingerprint) {
  const privateKey = parsePrivateKey(privateKeyPem);
  const derived = fingerprintOfPublicKey(/** @type {string} */ (createPublicKey(privateKey).export({ type: 'spki', format: 'pem' })));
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
 * @param {Record<string, unknown>} manifest
 * @param {unknown} signatureBlock
 * @param {unknown} keyring
 * @returns {{ keyFingerprint: string }}
 */
export function verifyManifestSignature(manifest, signatureBlock, keyring) {
  if (!signatureBlock || typeof signatureBlock !== 'object' || Array.isArray(signatureBlock)) {
    throw sigFail('malformed-signature', 'Signature block must be an object.');
  }
  const block = /** @type {{ alg?: unknown, keyFingerprint?: unknown, signature?: unknown }} */ (signatureBlock);
  for (const key of Object.keys(block)) {
    if (!BLOCK_KEYS.has(key)) throw sigFail('malformed-signature', `Signature block: unknown key "${key}".`);
  }
  if (block.alg !== 'ed25519') {
    throw sigFail('alg-mismatch', `Unsupported signature alg: ${JSON.stringify(block.alg)} (expected "ed25519").`);
  }
  const { keyFingerprint, signature } = block;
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
  /** @type {Keyring} */
  let ring;
  try {
    ring = validateKeyring(keyring);
  } catch (err) {
    const e = /** @type {{ message?: unknown } | null | undefined} */ (err);
    throw sigFail('malformed-keyring', `Keyring is invalid: ${String(e?.message ?? err)}`);
  }
  const entry = ring.keys.find((k) => k.fingerprint === keyFingerprint);
  if (!entry) throw sigFail('unknown-key', `No keyring key matches fingerprint ${keyFingerprint}.`, { keyFingerprint });
  if (entry.revoked) throw sigFail('revoked-key', `Keyring key ${keyFingerprint} is revoked.`, { keyFingerprint });
  let publicKey;
  try {
    publicKey = parsePublicKey(entry.publicKey);
  } catch (err) {
    const e = /** @type {{ message?: unknown } | null | undefined} */ (err);
    throw sigFail('malformed-keyring', `Keyring key ${keyFingerprint} is unusable: ${String(e?.message ?? err)}`, { keyFingerprint });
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

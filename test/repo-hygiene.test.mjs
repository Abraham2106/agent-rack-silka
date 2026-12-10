// Repository hygiene guard over tracked text files: no personal absolute
// home paths and no credential literals. Patterns are deliberately narrow
// (surveyed against HEAD: personal paths appear only as placeholders, and
// quoted credential literals appear only as fake test values) so real leaks
// stand out without flagging variable assignments or env lookups.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['node_modules', '.git', 'visualizations']);

function trackedFiles() {
  try {
    return execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' })
      .split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch {
    const found = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (!SKIP_DIRS.has(entry.name)) walk(path.join(dir, entry.name));
        } else {
          found.push(path.relative(root, path.join(dir, entry.name)).split(path.sep).join('/'));
        }
      }
    };
    walk(root);
    return found;
  }
}

function textLines() {
  const lines = [];
  for (const rel of trackedFiles()) {
    let buf;
    try { buf = fs.readFileSync(path.join(root, rel)); } catch { continue; }
    if (buf.includes(0)) continue; // binary
    buf.toString('utf8').split(/\r?\n/).forEach((text, i) => lines.push({ file: rel, line: i + 1, text }));
  }
  return lines;
}

// (a) Personal Windows home paths. Both separators are scanned because the
// tree uses the forward-slash form in fixtures. Hits on HEAD were only
// placeholders, pinned below by username segment.
const PATH_ALLOWLIST = [
  { file: 'test/hub.test.mjs', username: 'x', reason: 'single-letter fixture home directory' },
  { file: 'test/hub-allowed-workspaces.test.mjs', username: 'x', reason: 'single-letter fixture workspace root' },
  { file: 'archive/historical/reports/qa.md', username: '<usuario>', reason: 'angle-bracket placeholder quoted from a log line' },
  { file: 'archive/historical/reports/qa.md', username: '<user>', reason: 'angle-bracket placeholder for a user folder' },
];
const PLACEHOLDER_USERNAMES = new Set(['x', 'usuario', 'user', 'username', 'yourname', 'example']);

// (b) Credential literals: a credential name assigned a quoted literal of at
// least 8 chars, or an env-style NAME=value line. On HEAD the only quoted
// hits are the fake test values allowlisted below.
const CREDENTIAL_ALLOWLIST = [
  { file: 'test/hub-ready.test.mjs', valuePrefix: 'test-', reason: 'redaction fixtures using an obviously fake token' },
  { file: 'test/a2a-protocol.test.mjs', valuePrefix: 'sk-abcdefgh', reason: 'secret-shaped redaction fixture; value appears only inside an assertion that it never reaches the journal' },
  { file: 'test/run-sync-network.test.mjs', valuePrefix: 'sync-network-test-token-', reason: 'fake sync bearer fixture for loopback auth tests; compared only for equality/absence, never a real credential' },
  { file: 'test/run-sync-autosync.test.mjs', valuePrefix: 'test-autosync-', reason: 'fake sync bearer fixtures for autosync auth tests; assigned only through process.env inside the test and compared for absence in outputs, never real credentials' },
];
const PLACEHOLDER_VALUE = /^(test[-_]|fake|example|placeholder|redacted|your[-_]|xxx)/i;

function pathAllowed(file, username) {
  const name = username.toLowerCase();
  if (name.startsWith('<') || PLACEHOLDER_USERNAMES.has(name)) return true;
  return PATH_ALLOWLIST.some((e) => e.file === file && e.username.toLowerCase() === name);
}

function credentialAllowed(file, value) {
  if (PLACEHOLDER_VALUE.test(value)) return true;
  return CREDENTIAL_ALLOWLIST.some((e) => e.file === file && value.startsWith(e.valuePrefix));
}

test('tracked text files contain no personal absolute home paths', () => {
  const lines = textLines();
  assert.ok(lines.length > 1000, `parser sanity: scanned only ${lines.length} lines`);
  const violations = [];
  const re = /[A-Za-z]:[\\/]Users[\\/][^\s"'`)\]};,]+/g;
  for (const { file, line, text } of lines) {
    for (const match of text.matchAll(re)) {
      const username = match[0].split(/[\\/]/)[2] || '';
      if (!pathAllowed(file, username)) violations.push(`${file}:${line}: ${match[0]}`);
    }
  }
  assert.deepEqual(violations, [], 'personal absolute paths in tracked files');
});

test('tracked text files contain no credential literals', () => {
  const lines = textLines();
  const quoted = /\b(api[_-]?key|apikey|secret|password|passwd|access[_-]?token|auth[_-]?token|token)\b\s*[:=]\s*["']([^"'\n]{8,})["']/gi;
  const envStyle = /^\s*[A-Za-z0-9_.-]*(?:TOKEN|SECRET|PASSWORD|API[_-]?KEY)\s*=\s*([^\s#]{8,})/;
  const violations = [];
  for (const { file, line, text } of lines) {
    for (const match of text.matchAll(quoted)) {
      if (!credentialAllowed(file, match[2])) violations.push(`${file}:${line}: ${match[1]}=<quoted literal>`);
    }
    const env = envStyle.exec(text);
    if (env && !credentialAllowed(file, env[1])) violations.push(`${file}:${line}: env-style credential assignment`);
  }
  assert.deepEqual(violations, [], 'credential literals in tracked files');
});

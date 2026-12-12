import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const notesUrl = pathToFileURL(path.resolve('src/silka/notes.mjs')).href;

function run(code, dir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
      env: { ...process.env, SILKA_CONFIG_DIR: dir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = '';
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('exit', (exitCode) => {
      if (exitCode === 0) resolve();
      else reject(new Error(err || `exit ${exitCode}`));
    });
  });
}

test('two processes do not step on notes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-notes-'));
  const write = `
    import { appendNote } from ${JSON.stringify(notesUrl)};
    for (let i = 0; i < 40; i++) appendNote({ sessionId: 's', text: 'n' + i });
  `;
  const read = `
    import { unreadNotes } from ${JSON.stringify(notesUrl)};
    for (let i = 0; i < 20; i++) unreadNotes({ markRead: true });
  `;
  await Promise.all([run(write, dir), run(read, dir)]);
  const body = fs.readFileSync(path.join(dir, 'notes', 's.jsonl'), 'utf8').trim().split(/\n/).filter(Boolean);
  assert.equal(body.length, 40);
  const ids = new Set(body.map((line) => JSON.parse(line).id));
  assert.equal(ids.size, 40);
});

test('SN-01: Two sessions write at once and each note is left in your file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-notes-'));
  const writer = (sid) => `
    import { appendNote } from ${JSON.stringify(notesUrl)};
    for (let i = 0; i < 60; i++) appendNote({ sessionId: ${JSON.stringify(sid)}, text: 'n' + i });
  `;
  await Promise.all([run(writer('sesion-a'), dir), run(writer('sesion-b'), dir)]);
  for (const sid of ['sesion-a', 'sesion-b']) {
    const notes = fs.readFileSync(path.join(dir, 'notes', `${sid}.jsonl`), 'utf8').trim().split(/\n/).map((l) => JSON.parse(l));
    assert.equal(notes.length, 60);
    assert.ok(notes.every((note) => note.sessionId === sid));
  }
  assert.equal(fs.existsSync(path.join(dir, 'notes.jsonl')), false);
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { resetContextRefStore, storeContextBody } from '../src/silka/context/ref-store.mjs';
import { createApiDispatcher } from '../src/silka/codemode/api-dispatch.mjs';

test('silka.get resolves ctx:', async () => {
  resetContextRefStore();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-cx-get-'));
  const stored = storeContextBody(root, 'z'.repeat(800));
  assert.ok(stored.ref.startsWith('ctx:'));
  const dispatch = createApiDispatcher({
    workspace: root,
    callHub: async () => ({ content: [{ type: 'text', text: '{}' }] }),
    callBridgeTool: async () => '',
    listSessions: async () => [],
  });
  const body = await dispatch(['get'], [stored.ref]);
  assert.ok(String(body).includes('z'.repeat(50)));
});

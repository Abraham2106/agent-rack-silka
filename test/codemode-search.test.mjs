import assert from 'node:assert/strict';
import test from 'node:test';
import { extractSignatureBlocks, searchSignatures } from '../src/silka/codemode/search.mjs';
import { SILKA_API_VERSION } from '../src/silka/codemode/version.mjs';

const SAMPLE = `
export interface TaskSpec {
  title: string;
  setup?: string | string[];
  setupMode?: 'link' | 'install';
}

export interface LaunchOptions {
  isolate?: 'worktree';
}
`;

test('extractSignatureBlocks includes the full body of an interface', () => {
  const blocks = extractSignatureBlocks(SAMPLE);
  const task = blocks.find((b) => b.includes('TaskSpec'));
  assert.ok(task, 'TaskSpec block missing');
  assert.match(task, /title: string/);
  assert.match(task, /setup\?:/);
  assert.match(task, /setupMode\?:/);
  assert.match(task, /\n\}/);
});

test('silka_search returns TaskSpec with model fields (FR-CM-01)', () => {
  const hit = searchSignatures('TaskSpec title deliver');
  assert.equal(hit.version, SILKA_API_VERSION);
  assert.match(hit.fragments, /export interface TaskSpec/);
  assert.match(hit.fragments, /title: string/);
  assert.match(hit.fragments, /deliver\?:/);
  assert.ok(hit.bytes <= 4096);
});

test('silka_search documents isolate, setup and setupMode (FR-CM-04)', () => {
  const isolate = searchSignatures('isolate worktree launch');
  assert.match(isolate.fragments, /isolate\?: 'worktree'/);

  const setup = searchSignatures('TaskSpec setup setupMode');
  assert.match(setup.fragments, /setup\?:/);
  assert.match(setup.fragments, /setupMode\?: 'link' \| 'install'/);
});

test('silka_search reports the contract semver (FR-CM-08)', () => {
  const hit = searchSignatures('wait');
  assert.equal(hit.version, '1.4.0');
  assert.match(hit.version, /^\d+\.\d+\.\d+$/);
});
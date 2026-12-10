// Code Mode contract drift guard: the declarations in silka.d.ts must match the
// version exported by version.mjs and the methods the validation/dispatch layer
// actually implements. The dispatch switch is authoritative (it ends in
// E_NOT_IMPLEMENTED for unknown methods); api-schema.mjs cases are included too.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SILKA_API_VERSION } from '../src/silka/codemode/version.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const dts = read('src/silka/codemode/silka.d.ts');
const schemaSrc = read('src/silka/codemode/api-schema.mjs');
const dispatchSrc = read('src/silka/codemode/api-dispatch.mjs');
const taskModelSrc = read('src/silka/tasks/model.mjs');

// Extract one `export interface <Name> { ... }` block by brace counting over
// comment-stripped declarations, so JSDoc prose cannot create false hits.
function interfaceBlock(src, name) {
  const stripped = src.replace(/\/\*[\s\S]*?\*\//g, '');
  const head = new RegExp(`export interface ${name}\\b`).exec(stripped);
  assert.ok(head, `interface ${name} not found in silka.d.ts`);
  const open = stripped.indexOf('{', head.index);
  let depth = 0;
  for (let i = open; i < stripped.length; i += 1) {
    if (stripped[i] === '{') depth += 1;
    else if (stripped[i] === '}') {
      depth -= 1;
      if (depth === 0) return stripped.slice(open + 1, i);
    }
  }
  assert.fail(`interface ${name} block never closes`);
  return '';
}

const methodsOf = (block) => [...block.matchAll(/^\s{2}(\w+)\s*\(/gm)].map((m) => m[1]);
const fieldsOf = (block) => [...block.matchAll(/^\s{2}(\w+)\??:/gm)].map((m) => m[1]);

function declaredApiPaths() {
  const silka = interfaceBlock(dts, 'Silka');
  const paths = methodsOf(silka);
  for (const prop of fieldsOf(silka)) {
    const subName = `Silka${prop[0].toUpperCase()}${prop.slice(1)}`;
    for (const method of methodsOf(interfaceBlock(dts, subName))) paths.push(`${prop}.${method}`);
  }
  return paths;
}

function dispatchedPaths() {
  const found = new Set();
  for (const m of schemaSrc.matchAll(/case\s+'([^']+)'\s*:/g)) found.add(m[1]);
  for (const m of dispatchSrc.matchAll(/method\s*===\s*'([^']+)'/g)) found.add(m[1]);
  const prefixes = [...dispatchSrc.matchAll(/method\.startsWith\('([^']+)'\)/g)].map((m) => m[1]);
  return (candidate) => found.has(candidate) || prefixes.some((p) => candidate.startsWith(p));
}

test('SILKA_API_VERSION literal in silka.d.ts equals the exported version', () => {
  const literal = /SILKA_API_VERSION\s*:\s*'([^']+)'/.exec(dts);
  assert.ok(literal, 'typed SILKA_API_VERSION literal not found in silka.d.ts');
  assert.equal(literal[1], SILKA_API_VERSION);
  assert.match(SILKA_API_VERSION, /^\d+\.\d+\.\d+$/);
});

test('every method declared on the Silka interface is dispatched or validated', () => {
  const declared = declaredApiPaths();
  assert.ok(declared.length >= 30, `parser sanity: expected 30+ declared paths, got ${declared.length}`);
  const isDispatched = dispatchedPaths();
  const missing = declared.filter((candidate) => !isDispatched(candidate));
  assert.deepEqual(missing, [], 'declared in silka.d.ts but absent from api-schema/api-dispatch');
});

test('no TaskSpec field is unknown to the dispatch consumption path', () => {
  const fields = fieldsOf(interfaceBlock(dts, 'TaskSpec'));
  assert.ok(fields.includes('title') && fields.includes('setupMode'),
    `parser sanity: unexpected TaskSpec fields ${fields.join(', ')}`);
  // Conservative corpus: dispatch itself plus the normalize step dispatch
  // delegates to (planFromFile/planFromList and manager.launch run
  // normalizeTaskInput), which is where most TaskSpec fields are consumed.
  const corpus = `${dispatchSrc}\n${schemaSrc}\n${taskModelSrc}`;
  const unknown = fields.filter((field) => !new RegExp(`\\b${field}\\b`).test(corpus));
  assert.deepEqual(unknown, [], 'TaskSpec fields never referenced by dispatch/schema/task-model code');
});

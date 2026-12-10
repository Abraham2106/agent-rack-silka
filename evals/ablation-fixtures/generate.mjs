#!/usr/bin/env node
// Materialize frozen ablation fixture worktrees and check the freeze
// manifest (TRIAGE-D2-FIXTURE-FREEZE).
//
// Usage:
//   node evals/ablation-fixtures/generate.mjs --task <id> --out <dir>
//   node evals/ablation-fixtures/generate.mjs --all --out <dir>
//   node evals/ablation-fixtures/generate.mjs --check [--manifest <path>]
//   node evals/ablation-fixtures/generate.mjs --write-manifest [--manifest <path>]
//
// Materialization writes only the seed files plus assignment.json, in
// sorted order. Golden patches and verifier scripts are evaluator material
// and are never copied into a materialized worktree. Digests exclude
// mtimes (see manifest.mjs DIGEST_DEFINITION), so two generations of the
// same task are byte-identical by content digest.
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildArmPrompt } from '../ablation-run.mjs';
import {
  DEFAULT_MANIFEST_PATH,
  FIXTURES_ROOT,
  buildManifest,
  checkManifest,
  listTaskIds,
  materializeTask,
} from './manifest.mjs';

export const HELP = `Usage: node evals/ablation-fixtures/generate.mjs [options]
  --task <id>               materialize one task (bug-01..ref-04)
  --all                     materialize every task into <out>/<task-id>/
  --out <dir>               output directory (required with --task/--all)
  --check                   recompute manifest digests; exit nonzero on drift
  --write-manifest          (re)write manifest.json from the frozen fixtures
  --manifest <path>         manifest path (default: evals/ablation-fixtures/manifest.json)
  --fixtures-root <path>    fixtures root (default: evals/ablation-fixtures/)
  --help                    this text`;

function parseArgs(argv) {
  const o = { task: null, all: false, out: null, check: false, writeManifest: false, manifest: DEFAULT_MANIFEST_PATH, fixturesRoot: FIXTURES_ROOT, help: false };
  const value = (i, name) => {
    if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) throw new Error(`${name} requires a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--task': o.task = value(i++, a); break;
      case '--all': o.all = true; break;
      case '--out': o.out = resolve(value(i++, a)); break;
      case '--check': o.check = true; break;
      case '--write-manifest': o.writeManifest = true; break;
      case '--manifest': o.manifest = resolve(value(i++, a)); break;
      case '--fixtures-root': o.fixturesRoot = resolve(value(i++, a)); break;
      case '--help': case '-h': o.help = true; break;
      default: throw new Error(`unknown option: ${a}`);
    }
  }
  return o;
}

export function main(argv = process.argv.slice(2)) {
  let o;
  try {
    o = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n${HELP}\n`);
    return 2;
  }
  if (o.help) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  try {
    const actions = [o.check, o.writeManifest, Boolean(o.task), o.all].filter(Boolean).length;
    if (actions !== 1) throw new Error('exactly one of --task, --all, --check or --write-manifest is required');

    if (o.writeManifest) {
      const manifest = buildManifest({ fixturesRoot: o.fixturesRoot, promptBuilder: buildArmPrompt });
      writeFileSync(o.manifest, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      process.stdout.write(`manifest written: ${o.manifest} (${manifest.tasks.length} tasks)\n`);
      return 0;
    }

    if (o.check) {
      const { ok, drifts } = checkManifest({
        manifestPath: o.manifest,
        fixturesRoot: o.fixturesRoot,
        promptBuilder: buildArmPrompt,
      });
      if (!ok) {
        process.stderr.write(`manifest drift (${drifts.length}):\n${drifts.map((d) => `  - ${d}`).join('\n')}\n`);
        return 1;
      }
      process.stdout.write(`manifest OK: ${o.manifest}\n`);
      return 0;
    }

    if (!o.out) throw new Error('--out <dir> is required with --task/--all');
    if (o.task) {
      if (!listTaskIds(o.fixturesRoot).includes(o.task)) {
        throw new Error(`unknown task id: ${o.task}. Known: ${listTaskIds(o.fixturesRoot).join(', ')}`);
      }
      const files = materializeTask(o.task, o.out, { fixturesRoot: o.fixturesRoot });
      process.stdout.write(`materialized ${o.task} -> ${o.out} (${files.length} files)\n`);
      return 0;
    }
    // --all
    const ids = listTaskIds(o.fixturesRoot);
    for (const id of ids) materializeTask(id, join(o.out, id), { fixturesRoot: o.fixturesRoot });
    process.stdout.write(`materialized ${ids.length} tasks -> ${o.out}\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`error: ${error.message}\n`);
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}

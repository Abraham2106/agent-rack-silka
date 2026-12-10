#!/usr/bin/env node
// Static trace viewer for telemetry JSONL (MISSION §7.2). Renders the
// opt-in telemetry stream as one self-contained HTML page (per-run
// flame-style timeline; see src/silka/trace.mjs). Generated file only:
// no server, no network, no live tail.
//
// Usage:
//   node evals/perf/trace-view.mjs <telemetry.jsonl|-> <output.html> [--title <text>]
//     `-` reads the JSONL stream from stdin; blank and malformed lines
//     are skipped exactly as readTelemetryJsonl does for files.
//   Exit codes: 0 = HTML written; 2 = usage/configuration error.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readTelemetryJsonl } from '../../src/silka/telemetry.mjs';
import { assembleTraces, traceToHtml } from '../../src/silka/trace.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');

const HELP = `Usage: node evals/perf/trace-view.mjs <telemetry.jsonl|-> <output.html> [--title <text>]
  <telemetry.jsonl>  telemetry JSONL file, or - for stdin
  <output.html>      static HTML page to write
  --title <text>     page title (default: Silka telemetry traces)
  --help             this text`;

/** Parse JSONL text with readTelemetryJsonl semantics (blank/malformed lines skipped). */
export function parseTelemetryJsonlText(text) {
  const events = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch { /* partial line after a crash */ }
  }
  return events;
}

function parseCliArgs(argv) {
  const o = { input: null, output: null, title: undefined, help: false };
  const positionals = [];
  const value = (i, name) => {
    if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) throw new Error(`${name} requires a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const inline = a.includes('=') ? a.slice(a.indexOf('=') + 1) : null;
    const base = inline != null ? a.slice(0, a.indexOf('=')) : a;
    switch (base) {
      case '--title': o.title = inline ?? value(i++, a); break;
      case '--help': case '-h': o.help = true; break;
      default:
        if (a.startsWith('-') && a !== '-') throw new Error(`unknown option: ${a}`);
        positionals.push(a);
    }
  }
  if (o.help) return o;
  if (positionals.length !== 2) {
    throw new Error(`expected <telemetry.jsonl|-> and <output.html>, got ${positionals.length} positional argument(s)`);
  }
  o.input = positionals[0] === '-' ? '-' : path.resolve(positionals[0]);
  o.output = path.resolve(positionals[1]);
  return o;
}

export async function main(argv = process.argv.slice(2)) {
  let o;
  try {
    o = parseCliArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n${HELP}\n`);
    return 2;
  }
  if (o.help) {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  try {
    let events;
    if (o.input === '-') {
      events = parseTelemetryJsonlText(fs.readFileSync(0, 'utf8'));
    } else {
      try {
        events = readTelemetryJsonl(o.input);
      } catch (err) {
        throw new Error(`cannot read telemetry JSONL at ${o.input}: ${err?.message ?? err}`);
      }
    }
    const traces = assembleTraces(events);
    const html = traceToHtml(traces, o.title === undefined ? {} : { title: o.title });
    fs.mkdirSync(path.dirname(o.output), { recursive: true });
    fs.writeFileSync(o.output, html, 'utf8');
    const totalSteps = traces.reduce((acc, t) => acc + t.stepCount, 0);
    const totalErrors = traces.reduce((acc, t) => acc + t.errorCount, 0);
    const shown = path.isAbsolute(o.output)
      ? path.relative(root, o.output).split(path.sep).join('/')
      : o.output;
    process.stdout.write(
      `Wrote ${shown} (${traces.length} trace(s), ${totalSteps} step(s), ${totalErrors} error(s))\n`);
    return 0;
  } catch (error) {
    process.stderr.write(`error: ${error.message}\n`);
    return 2;
  }
}

const isMain = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  main().then((exitCode) => { process.exitCode = exitCode; });
}

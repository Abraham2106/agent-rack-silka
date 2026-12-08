#!/usr/bin/env node
import { performance } from 'node:perf_hooks';
import { connectProjectClient, projectStatus } from '../../src/silka/project-reconnect.mjs';

const [profile, id, name, origin, ...extra] = process.argv.slice(2);
if (!profile || !id || !name || !origin || extra.length) {
  console.error('Usage: node scripts/benchmark/project-reconnect.mjs <profile> <project-id> <name> <origin>');
  process.exit(1);
}

async function run(arm, conn = null) {
  const start = performance.now();
  const client = conn ?? await connectProjectClient(profile);
  const readyMs = conn ? null : performance.now() - start;
  try {
    let target = id;
    if (arm === 'find') {
      const found = await client.call('silka_project_find', { name, origin });
      if (found.total !== 1 || found.matches?.length !== 1) throw new Error('Fixture name is not unique');
      target = found.matches[0].projectSessionId;
    }
    const result = await projectStatus(client, target);
    if (result.projectSessionId !== id || result.total !== 0 || result.tasks.length !== 0) {
      throw new Error('Expected the named disposable fixture with zero tasks');
    }
    return { arm, readyMs, elapsedMs: performance.now() - start, calls: arm === 'find' ? 2 : 1, base: result.baseCommit };
  } finally {
    if (!conn) await client.close();
  }
}

const median = (values) => percentile(values, 0.5);
function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const index = (sorted.length - 1) * p;
  const lo = Math.floor(index);
  return sorted[lo] + (sorted[Math.ceil(index)] - sorted[lo]) * (index - lo);
}
function stats(pairs) {
  if (pairs.some((pair) => pair.find.base !== pair.direct.base) ||
      new Set(pairs.map((pair) => pair.direct.base)).size !== 1) throw new Error('Fixture commit changed');
  const summaries = Object.fromEntries(['find', 'direct'].map((arm) => {
    const rows = pairs.map((pair) => pair[arm]);
    const durations = rows.map(({elapsedMs}) => elapsedMs);
    return [arm, { medianMs: median(durations), p95Ms: percentile(durations, 0.95),
      medianReadyMs: rows[0].readyMs === null ? null : median(rows.map(({readyMs}) => readyMs)),
      calls: rows[0].calls }];
  }));
  return { pairs: pairs.length, ...summaries,
    pairedMedianGain: median(pairs.map((p) => 1 - p.direct.elapsedMs / p.find.elapsedMs)),
    samples: pairs.map(({find, direct}) => ({ findMs: find.elapsedMs, directMs: direct.elapsedMs,
      findReadyMs: find.readyMs, directReadyMs: direct.readyMs })) };
}

const result = {};
for (const condition of ['cold', 'warm']) {
  const conn = condition === 'warm' ? await connectProjectClient(profile) : null;
  const pairs = [];
  try {
    for (let pair = 0; pair < 10; pair++) {
      const row = {};
      for (const arm of (pair % 2 ? ['direct', 'find'] : ['find', 'direct'])) row[arm] = await run(arm, conn);
      pairs.push(row);
    }
  } finally {
    if (conn) await conn.close();
  }
  result[condition] = stats(pairs);
}
console.log(JSON.stringify(result, null, 2));

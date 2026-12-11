// Load-trace customization hooks for the feature-flag tests: appends the
// resolved file path of every src/silka module to the trace file given via
// register() data. Runs in the loader thread; appends are synchronous so the
// parent process can read the finished trace after the child exits.
import fs from 'node:fs';

let traceFile = null;

export function initialize(data) {
  traceFile = data?.traceFile ?? null;
}

export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context);
  const url = resolved?.url ?? '';
  if (traceFile && url.startsWith('file:')) {
    let pathname = '';
    try { pathname = decodeURIComponent(new URL(url).pathname); } catch { pathname = ''; }
    const normalized = pathname.replaceAll('\\', '/');
    if (/\/src\/silka\/(?:[^/]+\/)?[^/]+\.mjs$/.test(normalized)) {
      try { fs.appendFileSync(traceFile, normalized + '\n'); } catch { /* trace is best-effort evidence */ }
    }
  }
  return resolved;
}

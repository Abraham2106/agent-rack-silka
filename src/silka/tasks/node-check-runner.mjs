import { run } from 'node:test';
import path from 'node:path';

// Exit code: 0 passed, 1 a test failed, 2 a file has no passing test, 3 a file
// stopped before its end. The report has no times or absolute paths, so running
// the same command on the same commit again gives the same bytes.
const files = [];
for (const file of process.argv.slice(2)) {
  // One run per file: every event belongs to it, whichever path the event names
  // (an imported helper that registers the tests, a checkout behind a junction).
  const stream = run({ files: [file], concurrency: 1 });
  let failed = false, started = false, finished = false, passed = 0, tests = 0;
  stream.on('test:fail', event => { if (event.todo === undefined && event.skip === undefined) failed = true; });
  // Node also emits a passing event for the file itself when it has no tests.
  // This only words the reason: a pass needs the summary below.
  stream.on('test:pass', event => { if (path.resolve(event.name) !== path.resolve(file)) started = true; });
  // Node names a file in a summary only when that file ran to its end. Ending
  // the process early, or a Node without this event, proves nothing.
  stream.on('test:summary', ({ file: summarized, counts }) => {
    if (!summarized) return;
    finished = true;
    passed = counts.passed;
    tests = counts.tests - counts.skipped - counts.todo;
  });
  await new Promise(resolve => { stream.on('end', resolve); stream.resume(); });
  files.push({ file, failed, stopped: started && !finished, passed, tests });
}
const exitCode = files.some(f => f.failed) ? 1 : files.some(f => f.stopped) ? 3 : files.some(f => !f.passed) ? 2 : 0;
console.log(JSON.stringify({ exitCode, files }));
process.exitCode = exitCode;

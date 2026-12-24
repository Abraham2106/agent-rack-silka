import { run } from 'node:test';
import path from 'node:path';
const files = process.argv.slice(2);
const covered = new Set();
let failed = false;
const stream = run({ files, concurrency: 1 });
stream.on('test:fail', event => { if (!event.todo && !event.skip) failed = true; });
stream.on('test:pass', event => {
  if (event.file && !event.skip && !event.todo && event.details.type === 'test'
    && path.resolve(event.name) !== path.resolve(event.file)) covered.add(path.resolve(event.file));
});
stream.on('end', () => {
  process.exitCode = failed ? 1 : files.every(f => covered.has(path.resolve(f))) ? 0 : 2;
  console.log('silka-check:' + process.exitCode);
});
stream.resume();

// Runs the tests of a task over a folder with its src/. node bench/score.mjs <task> <folder> [accept|hidden]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MINUTE = 60000;
const run = (cwd, file) => new Promise(resolve => {
  const child = spawn(process.execPath, ['--test', '--test-reporter=tap', '--test-timeout=' + MINUTE, file], { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
  let out = ''; child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 3 * MINUTE);
  child.on('close', () => { clearTimeout(timer); resolve(out); });
});

/** How many tests exist, which failed and why. A module that is missing fails all the tests of its file. */
export async function score(task, folder, kind = 'hidden') {
  const from = path.join(import.meta.dirname, 'tasks', task), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-'));
  try {
    if (fs.existsSync(path.join(folder, 'src'))) fs.cpSync(path.join(folder, 'src'), path.join(dir, 'src'), { recursive: true });
    fs.cpSync(path.join(from, kind), path.join(dir, kind), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), '{ "type": "module" }\n');
    const failed = []; let total = 0;
    for (const file of fs.readdirSync(path.join(dir, kind)).sort()) {
      const names = [...fs.readFileSync(path.join(dir, kind, file), 'utf8').matchAll(/^test\('([^']+)'/gm)].map(m => m[1]), out = await run(dir, kind + '/' + file);
      total += names.length;
      for (const name of names) if (!out.split(/\r?\n/).some(line => new RegExp(`^\\s*ok \\d+ - `).test(line) && line.trim().endsWith(' - ' + name))) {
        const at = out.indexOf('- ' + name), why = /error: (?:\|-\s*)?([\s\S]{0,300})/.exec(out.slice(Math.max(0, at)))?.[1] ?? out.slice(-300);
        failed.push({ test: file.replace('.test.mjs', '') + ': ' + name, why: why.replaceAll(/\s+/g, ' ').trim() });
      }
    }
    return { total, passed: total - failed.length, failed };
  } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [, , task, folder, kind] = process.argv, r = await score(task, path.resolve(folder), kind);
  console.log(`${task} ${kind ?? 'hidden'} ${r.passed}/${r.total}`); for (const f of r.failed) console.log('  ' + f.test + ' -> ' + f.why);
  process.exitCode = r.failed.length ? 1 : 0;
}

// Stands before the real Codex and breaks on request: the file FAULT names says how. The shim of Silka calls it with CODEX_BIN.
//   dry    every launch says that the account has no usage left, until the file goes away
//   hang   the next launch never says anything and never ends
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const here = import.meta.dirname, fault = path.join(here, 'fault'), log = path.join(here, 'faults.jsonl');
const real = fs.readFileSync(path.join(here, 'real'), 'utf8').trim();
let what = '';
try { what = fs.readFileSync(fault, 'utf8').trim(); } catch { /* None now. */ }
const note = how => fs.appendFileSync(log, JSON.stringify({ at: new Date().toISOString(), how, pid: process.pid, cwd: process.cwd() }) + '\n');
if (what === 'dry') {
  note('dry');
  process.stderr.write("You've hit your usage limit. Try again later.\n");
  process.exit(1);
}
if (what === 'hang') {
  try { fs.renameSync(fault, fault + '-' + process.pid); note('hang'); await new Promise(resolve => setTimeout(resolve, 2 ** 31 - 1)); } catch { /* Another launch took it. */ }
}
const child = spawn(process.execPath, [real, ...process.argv.slice(2)], { stdio: 'inherit', windowsHide: true });
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));

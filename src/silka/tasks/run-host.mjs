// Process that supports a `run` recipe in Windows (FR-TK-15). Silka launches it with `detached`, and it
// Launch the recipe shell without `detached` and wait for it to end. It takes two measures:
// - powershell.exe does not start well with `detached` (dies instantly), so the shell is not launched
//   detached directamente;
// - a child without `detached` dies when the one who launched it comes out (the CLI, for example).
//   He survives his father, and so does the shell he holds.
// The pid of this process is that of the run: `taskkill /T` on it closes the whole tree.
import { spawn } from 'node:child_process';

const job = JSON.parse(process.argv[2] || '{}');
const child = spawn(job.file, job.args, {
  stdio: 'inherit',
  windowsHide: true,
  windowsVerbatimArguments: Boolean(job.verbatim),
});
child.on('exit', (code) => process.exit(code ?? 1));
child.on('error', () => process.exit(1));

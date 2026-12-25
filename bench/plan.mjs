import fs from 'node:fs';
import path from 'node:path';

/** The files of the text that an example needs: a commit without them cannot pass it. */
export function plan(task) {
  const from = path.join(import.meta.dirname, 'tasks', task), spec = new Set([...fs.readFileSync(path.join(from, 'SPEC.md'), 'utf8').matchAll(/^## (src\/\S+)/gm)].map(m => m[1]));
  const visit = (file, seen) => { for (const [, f] of fs.readFileSync(file, 'utf8').matchAll(/from '(\.[^']+)'/g)) { const name = path.posix.join('src', path.basename(f)); if (!seen.has(name)) { seen.add(name); visit(path.join(from, 'reference', name), seen); } } return seen; };
  return fs.readdirSync(path.join(from, 'accept')).sort().map(f => ({ file: 'accept/' + f, needs: [...visit(path.join(from, 'accept', f), new Set())].filter(n => spec.has(n)) }));
}

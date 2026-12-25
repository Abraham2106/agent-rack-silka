// Reads the run journal in the format that it has on disk, whichever it is.
import fs from 'node:fs';
import path from 'node:path';
import { createRunStore, LOG_FILE_NAME, SNAPSHOT_FILE_NAME } from '../src/silka/runs/run-store.mjs';

/** Its state, read again from the files. */
export const journalState = directory => createRunStore({ directory }).load().state;

/** Everything that is on disk, to prove that nothing was written. Empty when there is no journal. */
export const journalBytes = directory => Buffer.concat(['runs.json', LOG_FILE_NAME, SNAPSHOT_FILE_NAME]
  .map(name => path.join(directory, name)).filter(file => fs.existsSync(file)).map(file => fs.readFileSync(file)));

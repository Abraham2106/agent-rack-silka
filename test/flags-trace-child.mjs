// Child entry for the load-trace tests. Modes:
//   connector         flags as inherited; construct run tools, open+send a
//                     run through the actions, then report tool names and
//                     the modules loaded so far (construction) and at exit.
//   on-first-use      same, then call the sync export and A2A send actions
//                     (the lazy first-use imports must appear only after).
// Env: SILKA_CONFIG_DIR/SILKA_DATA_DIR point at the parent's temp dirs,
// SILKA_FLAG_TRACE_FILE is the trace file, SILKA_FLAG_TRACE_WORKSPACE is the
// fake project root.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRunTools } from '../src/silka/run-connector.mjs';

const mode = process.argv[2] ?? 'connector';
const projectSessionId = '00000000-0000-4000-8000-0000000000f1';
const workspace = process.env.SILKA_FLAG_TRACE_WORKSPACE;

const fakeProjects = {
  requireProject(id) {
    if (id !== projectSessionId) throw Object.assign(new Error('unavailable'), { code: 'E_NOT_FOUND' });
    return { id, root: workspace };
  },
  delegation: () => ({
    async observeRuntime() { throw Object.assign(new Error('unused'), { code: 'E_POLICY' }); },
    async confirmedSession() { return null; },
    async send() { throw Object.assign(new Error('unused'), { code: 'E_POLICY' }); },
  }),
};
const schema = (name, description, properties, required = Object.keys(properties)) => ({
  name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
});

function loadedBasenames() {
  try {
    return fs.readFileSync(process.env.SILKA_FLAG_TRACE_FILE, 'utf8')
      .split(/\r?\n/).filter(Boolean).map((line) => path.basename(line.trim()));
  } catch { return []; }
}

const runTools = createRunTools({
  settings: mode === 'on-first-use' ? { nodeId: 'node-a' } : {},
  projects: fakeProjects, ensureReady: async () => {}, connectorId: 'fixture', schema,
  projectSessionIdProp: { type: 'string', pattern: '^[0-9a-f-]{36}$' },
  sessionIdProp: { type: 'string', pattern: '^[A-Za-z0-9_-]{8,128}$' },
});
const opened = await runTools.actions.get('silka_run_open')({ projectSessionId });
await runTools.actions.get('silka_run_send')({ runId: opened.runId, text: 'trace note' });
const atConstruction = loadedBasenames();

if (mode === 'on-first-use') {
  const packet = await runTools.actions.get('silka_run_sync_export')({ runId: opened.runId });
  if (packet?.kind !== 'silka-run-sync') throw new Error('sync export on first use failed: ' + JSON.stringify(packet));
  const sent = await runTools.actions.get('silka_a2a_send')({
    envelope: {
      protocol: 'silka-a2a', version: 1, id: randomUUID(), kind: 'discover',
      from: { nodeId: 'node-a', participantId: 'alice', actor: 'fixture' },
      to: { participantId: 'bob' }, runId: opened.runId, projectSessionId,
      payload: {}, sentAt: new Date().toISOString(),
    },
  });
  if (!sent?.messageId) throw new Error('a2a send on first use failed: ' + JSON.stringify(sent));
}

console.log(JSON.stringify({
  tools: runTools.tools.map((tool) => tool.name),
  atConstruction,
  afterUse: loadedBasenames(),
}));

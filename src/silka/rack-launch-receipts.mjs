import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { withFileLock, writeDurableJson } from './lock.mjs';
import { stripSilkaMark } from './mark.mjs';
import { pathKey } from './paths.mjs';

export const launchTool = 'silka_internal_launch';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const reply = (result) => ({ content: [{ type: 'text', text: JSON.stringify(result) }] });

/**
 * Rack 0.12.1 calls trackRun after assigning the ID and before starting
 * the worker. Persist at that boundary, not after the transport responds.
 * Never persist prompts, output, credentials, or workspace paths.
 */
export function installLaunchReceipts(ctx, directory) {
  const manager = ctx.sessionManager;
  const native = ctx.toolMap.get('agent_session_create');
  if (typeof manager.trackRun !== 'function' || typeof native?.handler !== 'function') {
    throw new Error('This Agent Rack version cannot record launch receipts.');
  }
  const storage = new AsyncLocalStorage();
  const trackRun = manager.trackRun;
  manager.trackRun = function (session, prompt, resume) {
    const claim = storage.getStore();
    if (claim && !resume) {
      if (claim.sessionId || !uuid.test(session.id)) throw Error('Unexpected launch identity.');
      writeDurableJson(claim.file, { version: 1, binding: claim.binding, sessionId: session.id });
      claim.sessionId = session.id;
    }
    return trackRun.call(this, session, prompt, resume);
  };
  const tool = {
    name: launchTool, description: 'Recover a locally authorized Silka project launch.',
    inputSchema: { type: 'object', properties: {} },
    async handler(args) {
      const { operation, project, agent, workspace, mode, model, prompt } = args;
      if (![operation, project].every((id) => typeof id === 'string' && uuid.test(id))
        || !['read-only', 'workspace-write'].includes(mode)
        || ![agent, workspace, prompt].every((value) => typeof value === 'string' && value)
        || (model !== undefined && typeof model !== 'string')) return reply({ code: 'E_INPUT' });
      const payload = { agent, workspace, mode, model, prompt };
      const binding = digest([project, agent, pathKey(workspace), mode, model, stripSilkaMark(prompt)]);
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const file = path.join(directory, operation + '.json');
      return withFileLock(file + '.lock', () => {
        let saved;
        let hasReceipt = false;
        try {
          const raw = fs.readFileSync(file, 'utf8');
          hasReceipt = true;
          saved = JSON.parse(raw);
        }
        catch (err) { if (err.code !== 'ENOENT') return reply({ code: 'E_LAUNCH_UNKNOWN' }); }
        if (hasReceipt) {
          if (saved?.version !== 1 || !uuid.test(saved.sessionId ?? '') || saved.binding !== binding) {
            return reply({ code: 'E_CONFLICT' });
          }
          const session = manager.listSessions().find((s) => s.id === saved.sessionId);
          return reply(session ? { sessionId: session.id, agentId: agent, status: session.status, reused: true }
            : { sessionId: saved.sessionId, agentId: agent, status: 'interrupted', reused: true });
        }
        const claim = { file, binding };
        // The pinned native handler enters trackRun synchronously. Hold the
        // claim lock through that boundary so concurrent retries cannot spawn.
        const result = storage.run(claim, () => native.handler(payload));
        return Promise.resolve(result).then((value) => {
          if (!claim.sessionId) return reply({ code: 'E_LAUNCH_UNKNOWN' });
          return value;
        });
      });
    },
  };
  ctx.toolMap.set(tool.name, tool);
  // This is a host-to-host operation, not a tool advertised to workers.
}

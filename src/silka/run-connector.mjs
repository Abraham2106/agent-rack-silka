import fs from 'node:fs';
import path from 'node:path';
import { createOpenCodeObserver, openCodeMessageId } from './opencode-observer.mjs';
import { completionTarget } from './run-followup.mjs';
import { createPersistentRuns } from './persistent-runs.mjs';
import { silkaConfigDir } from './paths.mjs';

export function createRunTools({ settings, projects, connectorId, schema, projectSessionIdProp, sessionIdProp }) {
  const openCode = settings.openCodeUrl !== undefined
    ? createOpenCodeObserver(settings.openCodeUrl) : undefined;
  const destination = settings.runCompletion !== undefined
    ? completionTarget(settings.runCompletion) : undefined;
  const runs = createPersistentRuns({
    directory: path.join(silkaConfigDir(), 'persistent-runs'),
    authorize: projects.requireProject,
    observe: (projectId, sessionId) => projects.delegation(projectId).observeRuntime({ sessionId }),
    observeOpenCode: openCode && ((id, sid, mid) => openCode(projects.requireProject(id).root, sid, mid)),
    completionTarget: destination,
    findRackSession: (id, key, followupId) => projects.delegation(id).confirmedSession(key, followupId),
    actor: connectorId,
  });
  const openCodeEnabled = Boolean(openCode);
  const followEnabled = Boolean(destination);
  const runActions = new Map();
  const contract = JSON.parse(fs.readFileSync(new URL('./run-tools-v2.json', import.meta.url), 'utf8'));
  const exposed = [...contract.tools,
    schema('silka_run_open', 'Abre una corrida en un proyecto autorizado.', { projectSessionId: projectSessionIdProp }),
    schema('silka_run_observe', openCodeEnabled ? 'Observa un turno de Rack o un mensaje de usuario de OpenCode.' : 'Registra un final confirmado por Rack.', {
      runId: projectSessionIdProp, projectSessionId: projectSessionIdProp, sessionId: sessionIdProp,
      turn: { type: 'integer', minimum: 1 },
      ...(openCodeEnabled ? { messageId: { type: 'string', pattern: openCodeMessageId.source } } : {}),
    }, openCodeEnabled ? ['runId', 'projectSessionId', 'sessionId'] : undefined)];
  runActions.set('silka_run_open', runs.open);
  runActions.set('silka_run_inbox', runs.inbox);
  runActions.set('silka_run_send', runs.send);
  runActions.set('silka_run_evidence', runs.evidence);
  runActions.set('silka_run_observe', runs.observe);
  if (followEnabled) {
    exposed.push(schema('silka_run_followups', 'Lista el seguimiento del proyecto configurado.', {}));
    runActions.set('silka_run_followups', runs.followups);
    if (openCodeEnabled) {
      exposed.push(schema('silka_run_follow', 'Registra un turno existente de OpenCode.', {
        runId: projectSessionIdProp, sessionId: sessionIdProp, messageId: { type: 'string', pattern: openCodeMessageId.source },
      }));
      runActions.set('silka_run_follow', runs.follow);
    }
  }
  return { tools: exposed, actions: runActions, reserveDelegation: followEnabled ? runs.reserveDelegation : undefined };
}

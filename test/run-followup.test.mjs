import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createPersistentRuns } from '../src/silka/persistent-runs.mjs';
import { runFollowupPass } from '../src/silka/run-followup.mjs';

test('restart recovers exact Rack and OpenCode follow-ups and reconciles ambiguous publication', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-follow-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const projectSessionId = '00000000-0000-4000-8000-000000000001';
  const sessionId = '00000000-0000-4000-8000-000000000002';
  const external = { sessionId: 'ses_existing123', messageId: 'msg_prompt12345' };
  const target = { projectSessionId, repo: 'fixture/repo', pr: 3 };
  let running = true, bound = false, expectedFollowId;
  const make = (completionTarget = target) => createPersistentRuns({ directory, completionTarget, actor: 'fixture',
    authorize: (id) => assert.equal(id, projectSessionId),
    findRackSession: (id, key, followId) => {
      assert.deepEqual([id,key,followId], [projectSessionId,'first',expectedFollowId]);
      return bound ? sessionId : null;
    },
    observe: async () => ({ sessionId, turn: 1, status: running ? 'running' : 'completed' }),
    observeOpenCode: async () => running ? { state: 'pending' } : { state: 'terminal', status: 'completed' },
  });
  const { runId } = make().open({ projectSessionId });
  expectedFollowId = make().reserveDelegation(runId, projectSessionId, 'first').followupId;
  assert.equal(make().reserveDelegation(runId, projectSessionId, 'first').followupId, expectedFollowId);
  const { followupId } = make().follow({ runId, ...external });
  assert.throws(() => make().follow({ ...external, ...make().open({ projectSessionId }) }), { code: 'E_CONFLICT' });
  assert.deepEqual(make({ ...target, pr: 4 }).followups().targets, []);
  const comments = new Map();
  let checks = 0;
  const sweep = (restart) => runFollowupPass({ target, directory,
    call: (name,args) => name === 'silka_run_followups' ? make().followups(args) : make().observe(args),
    publisher: {
      checkTarget: async () => { checks++; },
      publish: async (body) => {
        assert.ok(!comments.has(body), 'must not duplicate a comment');
        comments.set(body, comments.size+1);
        if (!restart) throw Error('ambiguous response after accepted POST');
        return comments.get(body);
      },
      find: async (body) => comments.get(body),
    },
  });
  assert.deepEqual((await sweep(false)).map((r) => r.state), ['unresolved','pending']);
  bound = true;
  assert.deepEqual((await sweep(false)).map((r) => r.state), ['pending','pending']);
  assert.equal(checks, 0);
  running = false;
  assert.ok((await sweep(false)).every((r) => r.state === 'unresolved'));
  const recovered = await sweep(true);
  assert.deepEqual(await sweep(true), recovered);
  assert.deepEqual(recovered.map((r) => r.state), ['sent','sent']);
  assert.equal(comments.size, 2);
  const event = recovered.find((r) => r.id === followupId);
  assert.deepEqual(make().evidence({ eventId: event.eventId }).execution.binding, { adapter: 'opencode', ...external });
  await assert.rejects(runFollowupPass({ target: { ...target, pr: 9 }, directory,
    call: () => make().followups(), publisher: { publish: () => assert.fail('must not publish') } }), { code: 'E_SCOPE' });
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const repo = fileURLToPath(new URL('..', import.meta.url));
const child = [
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "import {createServerContext} from 'agent-rack';",
  "import {installLaunchReceipts, launchTool} from './src/silka/rack-launch-receipts.mjs';",
  "const [dir,operation,project,phase]=process.argv.slice(1);",
  "const journal=path.join(dir,'journal');",
  "const receipt=path.join(journal,operation+'.json');",
  "const count=path.join(dir,'dispatch');",
  "const ctx=await createServerContext(path.join(dir,'rack.json'));",
  "const track=ctx.sessionManager.trackRun;",
  "ctx.sessionManager.trackRun=function (...args){",
  "  fs.appendFileSync(count,'started\\n');",
  "  if(phase==='after-receipt')process.exit(42);",
  "  return track.apply(this,args);",
  "};",
  "installLaunchReceipts(ctx,journal);",
  "const rename=fs.renameSync;",
  "if(phase==='before-receipt')fs.renameSync=(from,to)=>{if(to===receipt)process.exit(42);return rename(from,to);};",
  "const input={operation,project,workspace:dir,agent:'opencode',mode:'read-only',prompt:'Benign launch fixture'};",
  "const invoke=async (args)=>JSON.parse((await ctx.toolMap.get(launchTool).handler(args)).content[0].text);",
  "try{console.log(JSON.stringify(await invoke(input)));}finally{await ctx.sessionManager.shutdown();}"
].join('\n');

for (const phase of ['before-receipt', 'after-receipt']) {
  test('Rack restart ' + phase + ' preserves at-most-once dispatch', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silka-launch-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const fake = path.join(dir, 'fixture.mjs');
    fs.writeFileSync(fake, 'console.log(JSON.stringify({type:"result", result:"fixture", session_id:"ses_fixture"}));');
    fs.writeFileSync(path.join(dir, 'rack.json'), JSON.stringify({ allowedWorkspaces: [dir],
      agents: { opencode: { name: 'Fixture', command: process.execPath, args: [fake], transport: 'claude_stream_json' } },
      security: { executionPolicy: 'read-only', sanitizeEnv: true, requireSseAuth: true } }));
    const operation = randomUUID(), project = randomUUID();
    const receipt = path.join(dir, 'journal', operation + '.json');
    const run = (step, scope = project) => spawnSync(process.execPath,
      ['--input-type=module', '-e', child, dir, operation, scope, step],
      { cwd: repo, encoding: 'utf8', timeout: 30_000, windowsHide: true });
    const crashed = run(phase);
    assert.equal(crashed.status, 42, crashed.stderr);
    const before = phase === 'before-receipt';
    assert.equal(fs.existsSync(receipt), !before);
    assert.equal(fs.existsSync(path.join(dir, 'dispatch')), !before);
    const original = before ? null : JSON.parse(fs.readFileSync(receipt, 'utf8')).sessionId;
    const recovered = run('restart');
    assert.equal(recovered.status, 0, recovered.stderr);
    const result = JSON.parse(recovered.stdout);
    if (before) assert.ok(result.sessionId);
    else assert.deepEqual(result, { sessionId: original, agentId: 'opencode', status: 'interrupted', reused: true });
    const mismatch = run('restart', randomUUID());
    assert.equal(mismatch.status, 0, mismatch.stderr);
    assert.deepEqual(JSON.parse(mismatch.stdout), { code: 'E_CONFLICT' });
    assert.equal(fs.readFileSync(path.join(dir, 'dispatch'), 'utf8'), 'started\n');
  });
}

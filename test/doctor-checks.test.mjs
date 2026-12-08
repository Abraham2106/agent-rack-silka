import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  checkAgentClis, checkHubs, checkNode, checkRepoRegistry, checkRunningCodeAge, checkSizes,
  checkWorktrees, checkWorktreesAllowed, coversPath, findInPath, isBrokenLink,
} from '../src/silka/doctor/checks.mjs';

const tmp = (label) => fs.mkdtempSync(path.join(os.tmpdir(), `silka-dr-${label}-`));

/** False context: no real processes, ports or config. It overwrites what each test looks at. */
function fakeCtx(over = {}) {
  const configDir = tmp('cfg');
  return {
    root: tmp('root'),
    env: { PATH: '' },
    home: tmp('home'),
    nodeVersion: 'v22.0.0',
    defaultPort: 8987,
    configDir,
    loadConfig: () => ({ port: 8987, config: { agents: {} } }),
    worktreesRoot: () => path.join(tmp('data'), 'wt'),
    listProcesses: () => [],
    startOf: () => null,
    probePort: async () => true,
    lastChangeMs: () => null,
    repos: () => [],
    worktreeTools: { listTaskRepos: () => [], worktreesBase: () => '' },
    taskWorktrees: () => [],
    ...over,
  };
}

const node = (pid, commandLine) => ({ pid, name: 'node.exe', commandLine });

test('DR-01a the worktrees folder not covered by the effective config is flaw', async () => {
  const ctx = fakeCtx();
  fs.writeFileSync(path.join(ctx.configDir, 'agent-rack.effective-8987.json'), JSON.stringify({ allowedWorkspaces: ['/otra/carpeta'] }));
  const p = await checkWorktreesAllowed(ctx);
  assert.equal(p.status, 'falla');
  assert.match(p.cause, /allowedWorkspaces/);
  assert.ok(p.fix);
});

test('DR-01b covered by the effective config is ok; without effective config it is notice', async () => {
  const wt = path.join(tmp('data'), 'wt');
  const ctx = fakeCtx({ worktreesRoot: () => wt });
  assert.equal((await checkWorktreesAllowed(ctx)).status, 'aviso', 'the hub has not written the config yet');
  fs.writeFileSync(path.join(ctx.configDir, 'agent-rack.effective-8987.json'), JSON.stringify({ allowedWorkspaces: [path.dirname(wt)] }));
  assert.equal((await checkWorktreesAllowed(ctx)).status, 'ok');
});

test('DR-01c coversPath: equal to or within a allowed, never a partial prefix', () => {
  assert.equal(coversPath(['/a/b'], '/a/b'), true);
  assert.equal(coversPath(['/a/b'], '/a/b/c'), true);
  assert.equal(coversPath(['/a/b'], '/a/bc'), false);
});

test('DR-01d Node below 20 is a failure', () => {
  assert.equal(checkNode(fakeCtx({ nodeVersion: 'v18.19.0' })).status, 'falla');
  assert.equal(checkNode(fakeCtx({ nodeVersion: 'v20.11.0' })).status, 'ok');
});

test('DR-02a several live hubs: fails listing the pids', async () => {
  const ctx = fakeCtx({ listProcesses: () => [node(101, '"node.exe" "C:\\x\\cli.mjs" hub'), node(202, '"node.exe" "C:\\x\\cli.mjs" hub')] });
  const p = await checkHubs(ctx);
  assert.equal(p.status, 'falla');
  assert.match(p.cause, /101/);
  assert.match(p.cause, /202/);
});

test('DR-02b a living hub that does not respond is failure; none is notice', async () => {
  const one = [node(101, '"node.exe" "C:\\x\\cli.mjs" hub')];
  assert.equal((await checkHubs(fakeCtx({ listProcesses: () => one, probePort: async () => false }))).status, 'falla');
  assert.equal((await checkHubs(fakeCtx({ listProcesses: () => one, probePort: async () => true }))).status, 'ok');
  assert.equal((await checkHubs(fakeCtx())).status, 'aviso');
});

test('DR-03 a bridge that started before the last change is notice; a new one is ok', async () => {
  const procs = [node(303, '"node.exe" "C:\\x\\cli.mjs" bridge')];
  const old = await checkRunningCodeAge(fakeCtx({ listProcesses: () => procs, lastChangeMs: () => 2_000_000, startOf: () => 1_000_000 }));
  const bridge = old.find((p) => p.id === 'bridge');
  assert.equal(bridge.status, 'aviso');
  assert.match(bridge.cause, /303/);
  assert.match(bridge.fix, /Reconnect the MCP bridge|open a new session/);
  const fresh = await checkRunningCodeAge(fakeCtx({ listProcesses: () => procs, lastChangeMs: () => 2_000_000, startOf: () => 3_000_000 }));
  assert.equal(fresh.find((p) => p.id === 'bridge').status, 'ok');
});

test('DR-02c a process that is only called cli.mjs without the role does not count as a hub', async () => {
  const procs = [node(1, '"node.exe" "C:\\x\\cli.mjs" ls'), { pid: 2, name: 'cmd.exe', commandLine: 'cmd /c start "silka hub" cli.mjs hub' }];
  assert.equal((await checkHubs(fakeCtx({ listProcesses: () => procs }))).status, 'aviso');
});

test('AG-01 CLI agent absent in the test PATH is failure; with test PATh and session is ok', async () => {
  const bin = tmp('bin');
  fs.writeFileSync(path.join(bin, 'codex'), '');
  const home = tmp('home');
  const config = { agents: {
    codex: { command: 'node', args: ['shim.mjs', 'codex'] },
    opencode: { command: 'node', args: ['shim.mjs', 'opencode'] },
  } };
  const ctx = fakeCtx({ env: { PATH: bin }, home, loadConfig: () => ({ port: 8987, config }) });
  const withoutSession = await checkAgentClis(ctx);
  const codexP = withoutSession.find((p) => p.id === 'cli-codex');
  assert.equal(codexP.status, 'falla', 'instalada pero sin credenciales');
  assert.equal(withoutSession.find((p) => p.id === 'cli-opencode').status, 'falla', 'not installed');
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{}');
  const withSession = await checkAgentClis(ctx);
  assert.equal(withSession.find((p) => p.id === 'cli-codex').status, 'ok');
});

test('AG-02 findInPath finds the executable only in the given directories', () => {
  const bin = tmp('path');
  fs.writeFileSync(path.join(bin, 'mi-cli'), '');
  assert.ok(findInPath('mi-cli', { PATH: bin }));
  assert.equal(findInPath('mi-cli', { PATH: tmp('vacio') }), null);
});

test('WT-01 orphaned worktrees and broken node_modules links', () => {
  const repo = tmp('repo');
  const base = tmp('base');
  const used = path.join(base, 'tk-usado');
  const orphan = path.join(base, 'tk-huerfano');
  fs.mkdirSync(used);
  fs.mkdirSync(orphan);
  // Broken link: junction to a destination that no longer exists.
  const gone = tmp('gone');
  fs.symlinkSync(gone, path.join(orphan, 'node_modules'), 'junction');
  fs.rmSync(gone, { recursive: true, force: true });
  assert.equal(isBrokenLink(path.join(orphan, 'node_modules')), true);

  const ctx = fakeCtx({
    worktreeTools: { listTaskRepos: () => [repo], worktreesBase: () => base },
    taskWorktrees: () => [used],
  });
  const [orphanP, linkP] = checkWorktrees(ctx);
  assert.equal(orphanP.status, 'aviso');
  assert.match(orphanP.name, /\(1\)/);
  assert.equal(linkP.status, 'aviso');
  assert.match(linkP.fix, /rmdir/);
  assert.doesNotMatch(linkP.fix, /rmdir \/s/, 'nunca sugiere borrar el destino con rmdir /s');
});

test('REG-01 registration with entries that no longer exist is notice; clean is ok', () => {
  const real = tmp('repo');
  fs.mkdirSync(path.join(real, '.silka', 'tasks-v1'), { recursive: true });
  assert.equal(checkRepoRegistry(fakeCtx({ repos: () => [real] })).status, 'ok');
  const p = checkRepoRegistry(fakeCtx({ repos: () => [real, path.join(tmp('x'), 'borrado')] }));
  assert.equal(p.status, 'aviso');
  assert.match(p.cause, /1 of 2/);
});

test('SZ-01 notes and small logs are ok', () => {
  const ctx = fakeCtx();
  fs.writeFileSync(path.join(ctx.configDir, 'notes.jsonl'), '{}\n');
  for (const p of checkSizes(ctx)) assert.equal(p.status, 'ok');
});

test('stale delegation MCP clients are diagnosed separately without exposing the profile path', async () => {
  const checks = await checkRunningCodeAge({
    lastChangeMs: () => 100_000,
    listProcesses: () => [
      { pid: 31, name: 'node.exe', commandLine: '"C:/Program Files/node.exe" "C:/Agent Rack/src/silka/cli.mjs" delegation-mcp "C:/private/work profile.json"' },
      { pid: 32, name: 'node', commandLine: 'node /silka/src/silka/cli.mjs bridge' },
      { pid: 33, name: 'node', commandLine: 'node arbitrary.mjs delegation-mcp /config.json' },
      { pid: 34, name: 'node', commandLine: 'node /silka/src/silka/cli.mjs delegation-mcp /private/work profile.json' },
    ],
    startOf: async (pid) => [31, 34].includes(pid) ? 10_000 : 110_000,
  });
  const delegation = checks.find(({id}) => id === 'delegation-mcp-code');
  assert.equal(delegation.status, 'aviso');
  assert.match(delegation.cause, /31, 34/);
  assert.doesNotMatch(JSON.stringify(checks), /private|profile.json|33/);
});

#!/usr/bin/env node
// Avoid heavy imports here so `silka ui` can show its splash before loading
// the hub client (MCP SDK, zod, ajv) and Ink (~900 modules total).
// startup-hint is dependency-free, so it is safe to load statically here.
import { missingDepsHint } from './startup-hint.mjs';

function printHelp() {
  console.log(`silka — hub and terminal UI for agent-rack sessions

  silka hub
  silka post|search|open|claim|spawn|wait|submit|budget ... --config <ensemble-profile>
  silka stop <sessionId>|--all --config <ensemble-profile>   (operator only: cancel one running session of the ensemble or its children, or pause them and cancel all)
  silka resume --config <ensemble-profile>   (operator only: undo that pause and retry a blocked coordinator)
  silka post <note|question|decision> "<text>" [--to <task-name>]   (a worker of an ensemble, in its worktree: tell the coordinator and the other workers)
  silka inbox [--wait [<eventId>]]   (a worker of an ensemble, in its worktree: what was written to its task, and every decision; --wait ends when something new is there, after that event)
  silka ls
  silka run <agent> "<prompt>" [--model m] [--workspace dir]
  silka send <id> "<message>" [--now]
  silka queue <id> [--clear]
  silka steer <id> "<message>"   (alias for send --now)
  silka note <id> "<text>"
  silka ui
  silka memory add|ls|confirm|expire|replace  (project memory; see memory --help)
  silka skills ls [--json] [--workspace dir]  (role skills in .silka/skills/)
  silka template publish <dir> --registry <dir> [--actor <name>] [--key <priv.pem>] [--keyring <ring.json>]   (publish a silka-template.json into a local directory registry)
  silka template install <name>[@<version>] --registry <dir> --target <dir> [--force] [--keyring <ring.json>] [--require-signature]   (hash-verified install; latest version when omitted)
  silka template list --registry <dir> [--json]
  silka template keygen --out <dir>   (Ed25519 signing keypair: signing-private.pem + signing-public.pem)
  silka template sign <registryDir>/<name>/<version> --key <priv.pem> [--keyring <ring.json>]   (attach signature to a published manifest)
  silka routing show [--workspace dir]   (effective model table by role and size, from .silka/routing.json)
  silka models [agent] [--refresh] [--json]
  silka models default <agent> <model>
  silka models filter <agent> [pattern...]   (no patterns clears the filter; --all ignores filters)
  silka mcp
  silka bridge
  silka delegation-mcp <config-local.json>
  silka project reply <eventId> --config <file> <text>
  silka project reconnect <projectSessionId> --config <config-local.json>
  silka project watch-runs --config <file> [--once]
  silka project watch-mission --config <file> [--once] [--telemetry <file>]   (profile mission:{runId,checkpoints}; loops until complete/needs-correction unless --once; --telemetry opts into a JSONL telemetry sink, relative to the profile dir)
  silka project watch-missions --config <file> [--once] [--telemetry <file>]   (profile missions:[{runId,checkpoints,priority?,wake?}]; fair multi-mission scheduler over ONE wake gate, priority/wake discovered from the run records; loops until every mission is terminal unless --once)
  silka project watch-completion <projectSessionId> <sessionId> --config <file> --repo <owner/name> --pr <n> --state <file> [--run <runId>] [--turn <n> | --message <msg_id>]
  silka ensembles [--json]   (who is in each ensemble, its tasks, messages and notes; reads the local journal and changes nothing)
  silka ensembles stats [--json]   (deliveries that failed their check, turns for each accepted commit and how often a person was needed)
  silka ensembles serve [--port <n>]   (the same as a live page with the flow, the team board and the time, on 127.0.0.1)
  silka rack --config <file> [--json] [--watch] [--interval <ms>]   (live rack snapshot: missions, state, load, reported-token cost, traces; --watch re-renders on store wake with a labeled safety-net poll)
  silka rack --html <file> --config <file> [--interval <ms>]   (write a static, self-contained HTML dashboard from the current snapshot; point-in-time, no server needed to view)
  silka rack serve --config <file> [--port <n>] [--interval <ms>]   (loopback-only HTML dashboard on 127.0.0.1, regenerated per request; read-only)
  silka rack kill|halt <runId> --config <file>   (halt mission advancement durably; journal preserved, hub sessions untouched)
  silka rack resume <runId> --config <file>
  silka rack talk <runId>   (prints the existing silka_run_send guidance; sends nothing)
  silka runs sync export <runId> --config <file> --file <packet.json> [--node <id>] [--cursor <eventId>] [--delivery-dir <dir>]   (export a run sync packet for another node; explicit pull, no auto-sync loop)
  silka runs sync import --config <file> --file <packet.json> [--node <id>] [--participant <id>] [--delivery-dir <dir>]   (import/merge a packet; divergent or tampered packets refuse with zero writes)
  silka runs sync failover <runId> --config <file> --node <newWriterNodeId> --epoch <expectedEpoch>   (transfer the single writer by epoch CAS)
  silka runs sync serve --config <file> [--port <n>] [--host <host>] [--token-ring <ring.json>] [--tls-cert <pemFile> --tls-key <pemFile> [--tls-ca <pemFile>]]   (authenticated sync server until SIGINT; plaintext binds loopback only, non-loopback --host requires TLS; token from SILKA_SYNC_TOKEN env or per-client --token-ring hashes, refused when unset)
  silka runs sync pull --url <baseUrl> --run <runId> --config <file> [--failover] [--tls-ca <pemFile>] [--tls-cert <pemFile> --tls-key <pemFile>] [--insecure]   (fetch a packet and import it locally; http loopback-only, non-loopback https requires tls flags (--insecure requires SILKA_SYNC_TLS_INSECURE=1 and a loopback url); --failover CASes from the local writerState)
  silka runs sync watch --config <file> --url <baseUrl> [--run <runId>]... [--tls-ca <pemFile>] [--tls-cert <pemFile> --tls-key <pemFile>] [--insecure]   (auto-sync loop until SIGINT: push-then-fetch per tracked run on store wake/fs.watch with the labeled 30s fallback; divergence surfaces and stops that pass, never merges; token from SILKA_SYNC_TOKEN env only; --insecure requires SILKA_SYNC_TLS_INSECURE=1 and a loopback url)
  silka connect <claude|codex|cursor|opencode|all> [--dry-run] [--with-graph]
  silka disconnect <claude|codex|cursor|opencode|all> [--dry-run]
  silka graph status [workspace]
  silka graph build [workspace]
  silka task run <plan-file> [--workspace dir] [--replace-discarded]
  silka plan status <planId> [workspace]
  silka task ls [workspace]
  silka verify <projectId> <sessionId> <full-commit> <test-file>... [--protect <path>]... [--minutes <1-60>]
  silka approve <projectId> <sessionId> <full-commit> <why>   (a person read that commit and accepts it; the record says that no test ran)
  silka task verify <id> [workspace]
  silka workspace run|stop|ls|archive <task> [name] [--workspace dir]   (recipe from silka.json)
  silka review ls [workspace]
  silka review approve <id> --version N [workspace]
  silka review reject <id> "<note>" --version N [workspace]
  silka review discard <id> --version N [workspace]
  silka merge ls [workspace]
  silka merge status <id> [workspace]
  silka metrics [ls|stats <agent> [model]|baseline [N]]
  silka doctor [--json]   check hubs, bridges, CLIs and worktrees without changing them; exit 1 on failure
  silka setup [--apply] [--json]   prepare Silka configuration (preview by default; --apply writes only to its config directory)

If the hub is not running, start it with: silka hub
bridge is the stdio MCP server that shares that hub.
graph build uses Graphify when installed; Silka otherwise works as usual.`);
}

// Long-running commands (hub, bridges, MCP servers) set this so the process stays alive.
let keepAlive = false;

async function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printHelp();
    if (cmd === 'help') console.log((await import('./ensemble-cli.mjs')).help.join('\n'));
    return;
  }
  // stop and resume are the operator's and not part of that grammar; inside a worker they are refused below.
  if (['post','inbox','search','open','claim','spawn','wait','submit','budget','stop','resume'].includes(cmd)) {
    // Claude Code runs without the shim that marks a worker. There the folder says it, unless an operator names a profile.
    if (process.env.SILKA_AGENT || process.env.SILKA_TASK_ID || Number(process.env.SILKA_DEPTH) > 0
      || (!argv.includes('--config') && !process.env.SILKA_ENSEMBLE_PROFILE && (await import('./containment.mjs')).insideTaskWorktree(process.cwd()))) {
      const { workerContext } = await import('./worker-context.mjs');
      console.log(JSON.stringify(workerContext(argv)));
      return;
    }
    await (await import('./ensemble-cli.mjs')).ensembleCli(argv);
    return;
  }
  if (cmd === 'hub') {
    const { startHub } = await import('./hub.mjs');
    await startHub();
    return;
  }
  if (cmd === 'mcp') {
    const { startMcp } = await import('./mcp.mjs');
    await startMcp();
    keepAlive = true;
    return;
  }
  if (cmd === 'delegation-mcp') {
    const { startDelegationBridge } = await import('./delegation-bridge.mjs');
    await startDelegationBridge(/** @type {string} */ (argv[1]));
    keepAlive = true;
    return;
  }
  if (cmd === 'project') {
    if (argv[1] === 'reply') {
      if (argv.length !== 6 || argv[3] !== '--config' || !argv[4] || !argv[5]) {
        throw new Error('Usage: silka project reply <eventId> --config <file> <text>');
      }
      const { requireRunsProfile } = await import('./connector-profile.mjs');
      requireRunsProfile(argv[4]);
      const { connectProjectClient } = await import('./project-reconnect.mjs');
      const connection = await connectProjectClient(argv[4]);
      try {
        console.log(JSON.stringify(await connection.call('silka_run_reply_worker', { eventId: argv[2], text: argv[5] })));
      } finally { await connection.close(); }
      return;
    }
    if (argv[1] === 'watch-runs') {
      if (argv[2] !== '--config' || !argv[3] || (argv[4] && argv[4] !== '--once') || argv.length > 5) {
        throw new Error('Usage: silka project watch-runs --config <file> [--once]');
      }
      const { requireRunsProfile } = await import('./connector-profile.mjs');
      requireRunsProfile(argv[3]);
      const { watchRunFollowups } = await import('./run-followup.mjs');
      await watchRunFollowups(argv[3], { once: argv[4] === '--once' });
      return;
    }
    if (argv[1] === 'watch-mission') {
      if (argv[2] !== '--config' || !argv[3]) {
        throw new Error('Usage: silka project watch-mission --config <file> [--once] [--telemetry <file>]');
      }
      let once = false;
      let telemetryFile;
      for (let i = 4; i < argv.length; i += 1) {
        if (argv[i] === '--once' && !once) once = true;
        else if (argv[i] === '--telemetry' && telemetryFile === undefined && argv[i + 1]) telemetryFile = argv[++i];
        else throw new Error('Usage: silka project watch-mission --config <file> [--once] [--telemetry <file>]');
      }
      const { requireRunsProfile } = await import('./connector-profile.mjs');
      requireRunsProfile(argv[3]);
      const { watchMission } = await import('./mission-supervisor.mjs');
      await watchMission(argv[3], { once, telemetryFile });
      return;
    }
    if (argv[1] === 'watch-missions') {
      if (argv[2] !== '--config' || !argv[3]) {
        throw new Error('Usage: silka project watch-missions --config <file> [--once] [--telemetry <file>]');
      }
      let once = false;
      let telemetryFile;
      for (let i = 4; i < argv.length; i += 1) {
        if (argv[i] === '--once' && !once) once = true;
        else if (argv[i] === '--telemetry' && telemetryFile === undefined && argv[i + 1]) telemetryFile = argv[++i];
        else throw new Error('Usage: silka project watch-missions --config <file> [--once] [--telemetry <file>]');
      }
      const { requireRunsProfile } = await import('./connector-profile.mjs');
      requireRunsProfile(argv[3]);
      // Scheduler is default-off: refuse before importing the scheduler
      // loop module while SILKA_RUN_SCHEDULER is unset.
      const { assertRunFeatureEnabled } = await import('./feature-flags.mjs');
      assertRunFeatureEnabled('scheduler');
      const { watchMissions } = await import('./mission-scheduler.mjs');
      await watchMissions(argv[3], { once, telemetryFile });
      return;
    }
    if (argv[1] === 'watch-completion') {
      const { parseCompletionArgs } = await import('./completion-args.mjs');
      const opts = parseCompletionArgs(argv.slice(2));
      if (opts.runId) {
        const { requireRunsProfile } = await import('./connector-profile.mjs');
        requireRunsProfile(opts.profile);
      }
      const { watchCompletion } = await import('./project-completion.mjs');
      const { status, eventId, commentId } = await watchCompletion(opts);
      console.log(JSON.stringify({ status, eventId, commentId }));
      return;
    }
    const [verb, projectSessionId, flag, profile, ...extra] = argv.slice(1);
    if (verb !== 'reconnect' || flag !== '--config' || !profile || extra.length) {
      throw new Error('Usage: silka project reconnect <projectSessionId> --config <config-local.json>');
    }
    const { reconnectProject } = await import('./project-reconnect.mjs');
    console.log(JSON.stringify(await reconnectProject(profile, /** @type {string} */ (projectSessionId))));
    return;
  }
  if (cmd === 'bridge') {
    const { startBridge } = await import('./bridge.mjs');
    await startBridge();
    keepAlive = true;
    return;
  }
  if (cmd === 'graph') {
    const { buildGraph, graphStatus } = await import('./graph.mjs');
    const sub = argv[1];
    const workspace = argv.slice(2).find((arg) => !arg.startsWith('--')) || process.cwd();
    if (sub === 'status') {
      console.log(graphStatus(workspace).text);
      return;
    }
    if (sub === 'build') {
      console.log(buildGraph(workspace));
      return;
    }
    throw new Error('Usage: silka graph build|status [workspace]');
  }
  if (cmd === 'logo') {
    // Render the mark at its original size in 24-bit color for terminal review.
    const { logoRows } = await import('./ui/theme.mjs');
    const size = Number(argv[1]) === 32 ? 32 : 64;
    /** @param {string} h @returns {string} */
    const hex = (h) => { const n = Number.parseInt(h.slice(1), 16); return `${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}`; };
    for (const row of logoRows(size)) {
      console.log(row.map((s) => (s.color ? `\x1b[38;2;${hex(s.color)}m` : '') + (s.backgroundColor ? `\x1b[48;2;${hex(s.backgroundColor)}m` : '') + s.text + '\x1b[0m').join(''));
    }
    return;
  }
  if (cmd === 'models') {
    const { loadModels, setDefaultModel } = await import('./models.mjs');
    const { loadSilkaConfig } = await import('./hub.mjs');
    const { configPath, config } = loadSilkaConfig();
    if (argv[1] === 'filter') {
      const { setModelFilter } = await import('./models.mjs');
      const [agent, ...patterns] = argv.slice(2);
      if (!agent) throw new Error('Usage: silka models filter <agent> [pattern...]');
      const kept = setModelFilter(agent, patterns);
      console.log(kept.length ? `${agent}: only models matching ${kept.join(' | ')}` : `${agent}: no filter`);
      return;
    }
    if (argv[1] === 'default') {
      const [agent, model] = argv.slice(2);
      if (!agent) throw new Error('Usage: silka models default <agent> <model>');
      setDefaultModel(configPath, agent, model);
      console.log(model ? `${agent}: default model → ${model}` : `${agent}: no default model`);
      return;
    }
    const refresh = argv.includes('--refresh');
    const asJson = argv.includes('--json');
    const only = argv.slice(1).find((arg) => !arg.startsWith('--'));
    const agents = only ? [only] : Object.keys(config.agents ?? {});
    /** @type {Record<string, { models: Array<{ id: string, name?: string, free?: boolean, available?: boolean }>, total: number, error?: string }>} */
    const out = {};
    for (const agent of agents) out[agent] = await loadModels(agent, { refresh, all: argv.includes('--all') });
    if (asJson) { console.log(JSON.stringify(out, null, 2)); return; }
    for (const [agent, cat] of Object.entries(out)) {
      const def = config.agents?.[agent]?.model;
      console.log(`
${agent}  (${cat.models.length}${cat.total > cat.models.length ? ` of ${cat.total}` : ''} models${def ? `, default: ${def}` : ''})${cat.error ? `  ! ${cat.error}` : ''}`);
      for (const m of cat.models.slice(0, only ? 400 : 8)) {
        const marks = [m.id === def ? '★' : ' ', m.free ? 'free' : '', m.available ? '' : '✗ unavailable'].filter(Boolean).join(' ');
        const name = m.name && !m.id.endsWith(m.name) ? `  ${m.name}` : '';
        console.log(`  ${m.id.padEnd(42)} ${marks}${name}`);
      }
      if (!only && cat.models.length > 8) console.log(`  … ${cat.models.length - 8} more (silka models ${agent})`);
    }
    return;
  }
  if (cmd === 'metrics') {
    const { metricsCommand } = await import('./metrics/cli.mjs');
    metricsCommand(argv.slice(1), process.cwd());
    return;
  }
  if (cmd === 'plan') {
    const sub = argv[1];
    const { parseArgs } = await import('./commands.mjs');
    const { positional } = parseArgs(argv.slice(2));
    if (sub === 'status') {
      const { planStatus } = await import('./integration/cli.mjs');
      const id = positional[0];
      const ws = positional[1] || process.cwd();
      if (!id) throw new Error('Usage: silka plan status <planId> [workspace]');
      planStatus(id, ws);
      return;
    }
    throw new Error('Usage: silka plan status <planId> [workspace]');
  }
  if (cmd === 'verify' || cmd === 'approve') {
    const { withClient } = await import('./hub.mjs');
    const { silkaConfigDir } = await import('./paths.mjs');
    const { join } = await import('node:path');
    const { approveSession, verifySession } = await import('./verifier.mjs');
    const { recordedTurn } = await import('./ensemble-workers.mjs');
    await withClient(async client => {
      const [project = '', , commit = ''] = argv.slice(1);
      const result = await (cmd === 'approve' ? approveSession : verifySession)(join(silkaConfigDir(), 'delegation', 'shared'), argv.slice(1), sessionId =>
        client.getSessionStatus(sessionId).catch(e => {
          const known = /not found/.test(String(e?.message)) ? recordedTurn(project, sessionId, commit) : null;
          if (known) return known;
          throw e;
        }));
      console.log(JSON.stringify(result));
      if (result.outcome !== 'passed') process.exitCode = 1;
    });
    return;
  }
  if (cmd === 'task') {
    const sub = argv[1];
    const { taskRunFromFile, taskList, taskVerify } = await import('./tasks/cli.mjs');
    const { parseArgs } = await import('./commands.mjs');
    const { flags, positional } = parseArgs(argv.slice(2));
    const workspace = flags.workspace || process.cwd();
    if (sub === 'run') {
      const planFile = positional[0];
      if (!planFile) throw new Error('Usage: silka task run <plan-file> [--workspace dir] [--replace-discarded]');
      const { withClient } = await import('./hub.mjs');
      const { createHubCallAdapter } = await import('./tasks/hub-call.mjs');
      const { loadSilkaConfig } = await import('./hub.mjs');
      await withClient(async (client) => {
        const { agents, config } = loadSilkaConfig();
        const def = agents[0] ? config.agents?.[agents[0]]?.model : '';
        await taskRunFromFile(planFile, {
          workspace,
          callHub: createHubCallAdapter(client),
          defaultAgent: agents[0] || 'codex',
          defaultModel: def || '',
          replaceDiscarded: Boolean(flags.replaceDiscarded),
        });
      });
      return;
    }
    if (sub === 'ls') {
      taskList(positional[0] || workspace);
      return;
    }
    if (sub === 'verify') {
      const id = positional[0];
      const ws = positional[1] || workspace;
      if (!id) throw new Error('Usage: silka task verify <id> [workspace]');
      taskVerify(id, ws);
      return;
    }
    throw new Error('Usage: silka task run|ls|verify ...');
  }
  if (cmd === 'workspace') {
    const sub = argv[1];
    const { taskWorkspaceCommand } = await import('./tasks/cli.mjs');
    const { parseArgs } = await import('./commands.mjs');
    const { flags, positional } = parseArgs(argv.slice(2));
    const workspace = flags.workspace || process.cwd();
    if (!['run', 'stop', 'ls', 'archive'].includes(/** @type {string} */ (sub))) {
      throw new Error('Usage: silka workspace run|stop|ls|archive <task> [name] [--workspace dir]');
    }
    const [taskId, name] = positional;
    if (!taskId) throw new Error(`Usage: silka workspace ${sub} <task>${sub === 'run' ? ' <name>' : ' [name]'} [--workspace dir]`);
    if (sub === 'run' && !name) throw new Error('Usage: silka workspace run <task> <name> [--workspace dir]');
    taskWorkspaceCommand(/** @type {string} */ (sub), taskId, name, workspace);
    return;
  }
  if (cmd === 'review') {
    const sub = argv[1];
    const { parseArgs } = await import('./commands.mjs');
    const { reviewApprove, reviewDiscard, reviewList, reviewReject } = await import('./review/cli.mjs');
    const { flags, positional } = parseArgs(argv.slice(2));
    const version = Number(flags.version);
    if (sub === 'ls') {
      reviewList(flags.workspace || positional[0] || process.cwd());
      return;
    }
    const id = positional[0];
    const ws = positional[1] || flags.workspace || process.cwd();
    if (sub === 'approve') {
      if (!id || !Number.isFinite(version)) throw new Error('Usage: silka review approve <id> --version N [workspace]');
      reviewApprove(id, ws, { version });
      return;
    }
    if (sub === 'reject') {
      const note = positional[1];
      const wsReject = positional[2] || flags.workspace || process.cwd();
      if (!id || !note || !Number.isFinite(version)) {
        throw new Error('Usage: silka review reject <id> "<note>" --version N [workspace]');
      }
      const { withClient } = await import('./hub.mjs');
      const { createHubCallAdapter } = await import('./tasks/hub-call.mjs');
      await withClient(async (client) => {
        await reviewReject(id, note, wsReject, { version, callHub: createHubCallAdapter(client) });
      });
      return;
    }
    if (sub === 'discard') {
      if (!id || !Number.isFinite(version)) throw new Error('Usage: silka review discard <id> --version N [workspace]');
      reviewDiscard(id, ws, { version });
      return;
    }
    throw new Error('Usage: silka review ls|approve|reject|discard ...');
  }
  if (cmd === 'merge') {
    const sub = argv[1];
    const { mergeList, mergeStatus } = await import('./merge/cli.mjs');
    const { parseArgs } = await import('./commands.mjs');
    const { flags, positional } = parseArgs(argv.slice(2));
    const ws = flags.workspace || process.cwd();
    if (sub === 'ls') {
      mergeList(positional[0] || ws);
      return;
    }
    if (sub === 'status') {
      const id = positional[0];
      if (!id) throw new Error('Usage: silka merge status <id> [workspace]');
      mergeStatus(id, positional[1] || ws);
      return;
    }
    throw new Error('Usage: silka merge ls|status ...');
  }
  if (cmd === 'routing') {
    // model-routing: `silka routing show [--workspace dir]` shows the effective routing table.
    if (argv[1] !== 'show') throw new Error('Usage: silka routing show [--workspace dir]');
    const { parseArgs } = await import('./commands.mjs');
    const { formatRoutingTable } = await import('./routing.mjs');
    const { loadSilkaConfig } = await import('./hub.mjs');
    const { flags } = parseArgs(argv.slice(2));
    const { agents, config } = loadSilkaConfig();
    const defaultAgent = agents[0] || 'codex';
    const defaultModel = config.agents?.[defaultAgent]?.model || '';
    console.log(formatRoutingTable(flags.workspace || process.cwd(), { defaultAgent, defaultModel }));
    return;
  }
  if (cmd === 'memory') {
    const { memoryCommand } = await import('./memory.mjs');
    memoryCommand(argv.slice(1), process.cwd());
    return;
  }
  if (cmd === 'skills') {
    // role-skills: `silka skills ls [--json]` lists role skills with their scope and size.
    const { skillsCommand } = await import('./skills.mjs');
    skillsCommand(argv.slice(1), process.cwd());
    return;
  }
  if (cmd === 'template') {
    const { templateCommand } = await import('./templates.mjs');
    await templateCommand(argv.slice(1), process.cwd());
    return;
  }
  if (cmd === 'doctor') {
    // Read-only environment check; does not require or start the hub.
    const { doctorCommand } = await import('./doctor/index.mjs');
    process.exitCode = await doctorCommand(argv.slice(1));
    return;
  }
  if (cmd === 'setup') {
    // Preview by default (--dry-run); --apply writes only under the Silka config directory.
    const { setupCommand } = await import('./setup/index.mjs');
    process.exitCode = setupCommand(argv.slice(1));
    return;
  }
  if (cmd === 'connect' || cmd === 'disconnect') {
    const { connectHarness, disconnectHarness } = await import('./connect.mjs');
    const dryRun = argv.includes('--dry-run');
    const withGraph = argv.includes('--with-graph');
    const target = argv.slice(1).find((arg) => !arg.startsWith('--'));
    if (!target) throw new Error(`Usage: silka ${cmd} <claude|codex|cursor|opencode|all> [--dry-run] [--with-graph]`);
    const text = cmd === 'connect'
      ? connectHarness(target, { dryRun, withGraph, workspace: process.cwd() })
      : disconnectHarness(target, { dryRun });
    console.log(text);
    return;
  }
  if (cmd === 'ensembles') {
    await (await import('./ensemble-page.mjs')).ensemblesCli(argv.slice(1));
    return;
  }
  if (cmd === 'rack') {
    const { runRackCommand } = await import('./rack-view.mjs');
    await runRackCommand(argv.slice(1));
    return;
  }
  if (cmd === 'runs') {
    if (argv[1] !== 'sync') {
      printHelp();
      throw new Error('Usage: silka runs sync export|import|failover|serve|pull|watch --config <file>');
    }
    // Sync verbs are default-off: refuse before importing run-sync.mjs
    // (and, for watch, before the autosync loop can load) while the
    // matching flag is unset. The autosync loop additionally needs the
    // sync tools in the bridge child, which inherits this env.
    const { assertRunFeatureEnabled } = await import('./feature-flags.mjs');
    assertRunFeatureEnabled('sync');
    if (argv[2] === 'watch') assertRunFeatureEnabled('autosync');
    const { runSyncCommand } = await import('./run-sync-command.mjs');
    await runSyncCommand(argv.slice(2));
    return;
  }
  if (!['ls', 'run', 'send', 'queue', 'steer', 'note', 'ui'].includes(cmd)) {
    printHelp();
    throw new Error(`Unknown command: ${cmd}`);
  }
  // UI and run start the hub in the background when needed, without a second terminal.
  /** @type {import('./ui/splash.mjs').SplashHandle | null} */
  let splash = null;
  /** @type {Promise<typeof import('./ui.mjs')> | null} */
  let uiModule = null;
  if (cmd === 'ui') {
    // React development mode validates every element and captures debug stacks, which
    // dominated typing CPU. Only this process uses the override; harnessFreeEnv strips
    // it before passing the environment to the hub, its agents and their `npm install`.
    if (process.env.NODE_ENV === undefined) {
      process.env.NODE_ENV = 'production';
      process.env.SILKA_UI_NODE_ENV = '1';
    }
    const { startSplash } = await import('./ui/splash.mjs');
    splash = startSplash();
    // Load Ink and React while connecting to the hub.
    uiModule = import('./ui.mjs');
    uiModule.catch(() => {});
  }
  try {
    const { ensureHub, hubStatus, withClient } = await import('./hub.mjs');
    // UI and run start the hub in the background when needed, without a second terminal.
    if ((cmd === 'ui' || cmd === 'run') && !hubStatus().alive) {
      if (splash) splash.phase('starting the hub');
      else process.stderr.write('Starting the hub in the background…\n');
      await ensureHub();
    }
    splash?.phase('connecting to the hub');
    const commands = cmd === 'ui' ? null : await import('./commands.mjs');
    await withClient(async (client, status) => {
      const cmds = /** @type {typeof import('./commands.mjs')} */ (commands);
      if (cmd === 'ls') return cmds.listSessionsCommand(client, status.port);
      if (cmd === 'run') return cmds.runSession(client, status, argv.slice(1));
      if (cmd === 'send') return cmds.sendMessage(client, argv.slice(1));
      if (cmd === 'queue') return cmds.queueCommand(client, argv.slice(1));
      if (cmd === 'steer') return cmds.steerSession(client, status, argv.slice(1));
      if (cmd === 'note') return cmds.noteSession(client, argv.slice(1));
      const splashHandle = /** @type {import('./ui/splash.mjs').SplashHandle} */ (splash);
      splashHandle.phase('loading the interface');
      const { runUi } = await /** @type {Promise<typeof import('./ui.mjs')>} */ (uiModule);
      const models = Object.fromEntries(status.agents.map((id) => [id, status.config.agents?.[id]?.model || '']));
      splashHandle.stop({ handoff: true });
      splash = null;
      return runUi({ client, port: status.port, agents: status.agents, models });
    });
  } finally {
    splash?.stop();
  }
}

main()
  .then(() => {
    if (keepAlive) return;
    process.exit(process.exitCode ?? 0);
  })
  .catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    const hint = missingDepsHint(err);
    if (hint) console.error(hint);
    process.exit(1);
  });

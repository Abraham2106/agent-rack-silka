// CLI half of cross-node run sync (`silka runs sync ...`). It was split out of
// run-sync.mjs so the packet core (exportRun/importRun/failoverRun) no longer
// has to lazy-import the server and loop modules that import the core: the core
// is a leaf, and this module statically imports core, server and loop.
import fs from 'node:fs';
import path from 'node:path';
import { requireRunsProfile } from './connector-profile.mjs';
import { assertRunFeatureEnabled } from './feature-flags.mjs';
import { silkaConfigDir } from './paths.mjs';
import { failoverRun, importRun, NODE_ID_PATTERN, assertNodeId, fail, input, uuidPattern } from './run-sync.mjs';

/**
 * @typedef {import('./run-sync.mjs').ParsedSyncArgs} ParsedSyncArgs
 * @typedef {import('./run-sync.mjs').SyncCommandSummary} SyncCommandSummary
 * @typedef {import('./run-sync.mjs').TokenRingCache} TokenRingCache
 * @typedef {import('./run-sync.mjs').SyncConnection} SyncConnection
 * @typedef {import('./run-sync.mjs').SyncPacket} SyncPacket
 * @typedef {import('./run-sync.mjs').ImportRunResult} ImportRunResult
 * @typedef {import('./run-sync.mjs').WriterStateSyncResult} WriterStateSyncResult
 * @typedef {import('./run-sync.mjs').RunSyncCommandDeps} RunSyncCommandDeps
 * @typedef {import('./run-sync.mjs').SyncProfileConfig} SyncProfileConfig
 */

// --- CLI: silka runs sync export|import|failover (thin dispatch in
// cli.mjs, handler here mirroring runRackCommand: requireRunsProfile gate,
// bridge child via connectProjectClient with GH tokens stripped, the tools
// do the work server-side). Sync stays explicit pull: these verbs move one
// packet per invocation; no loop is started here or anywhere in this slice.
export const RUN_SYNC_USAGE = 'Usage: silka runs sync export <runId> --config <file> --file <packet.json> [--node <id>] [--cursor <eventId>] [--delivery-dir <dir>]'
  + ' | silka runs sync import --config <file> --file <packet.json> [--node <id>] [--participant <id>] [--delivery-dir <dir>]'
  + ' | silka runs sync failover <runId> --config <file> --node <newWriterNodeId> --epoch <expectedEpoch> [--participant <id>] [--expected-writer <nodeId>]'
  + ' | silka runs sync serve --config <file> [--port <n>] [--host <host>] [--node <id>] [--delivery-dir <dir>] [--token-ring <ring.json>] [--tls-cert <pemFile> --tls-key <pemFile> [--tls-ca <pemFile>]] (sync server; plaintext binds loopback only, a non-loopback --host requires --tls-cert/--tls-key; auth from SILKA_SYNC_TOKEN env or a --token-ring file of per-client token hashes (revoked entries refused, re-read per request); runs until SIGINT)'
  + ' | silka runs sync pull --url <baseUrl> --run <runId> --config <file> [--failover] [--node <id>] [--participant <id>] [--delivery-dir <dir>] [--tls-ca <pemFile>] [--tls-cert <pemFile> --tls-key <pemFile>] [--insecure] (fetch a packet and import it locally; http is loopback-only, non-loopback https requires the tls flags (--insecure requires SILKA_SYNC_TLS_INSECURE=1 and a loopback url and warns per connection; refused otherwise); --failover reads the expected epoch from the local writerState)'
  + ' | silka runs sync watch --config <file> --url <baseUrl> [--run <runId>]... [--node <id>] [--participant <id>] [--delivery-dir <dir>] [--tls-ca <pemFile>] [--tls-cert <pemFile> --tls-key <pemFile>] [--insecure] (auto-sync loop until SIGINT: push-then-fetch per tracked run on store wake/fs.watch with the labeled 30s fallback safety net; divergence fails closed and surfaces, never merges; token from SILKA_SYNC_TOKEN env only, refused when unset; --insecure requires SILKA_SYNC_TLS_INSECURE=1 and a loopback url; without --run, runs are discovered for the profile project)';

/**
 * @param {string[]} [argv]
 * @returns {ParsedSyncArgs}
 */
export function parseSyncArgs(argv = []) {
  if (!Array.isArray(argv)) throw input(RUN_SYNC_USAGE);
  const verb = /** @type {string} */ (argv[0]);
  if (!['export', 'import', 'failover', 'serve', 'pull', 'watch'].includes(verb)) throw input(RUN_SYNC_USAGE);
  /** @type {string | null} */
  let runId = null;
  /** @type {string | null} */
  let config = null;
  /** @type {string | null} */
  let file = null;
  /** @type {string | undefined} */
  let nodeId;
  /** @type {string | undefined} */
  let cursor;
  /** @type {string | undefined} */
  let participantId;
  /** @type {string | undefined} */
  let deliveryDirectory;
  /** @type {string | undefined} */
  let expectedWriterNodeId;
  /** @type {number | undefined} */
  let expectedEpoch;
  /** @type {number | undefined} */
  let port;
  /** @type {string | undefined} */
  let url;
  /** @type {string | undefined} */
  let run;
  /** @type {string[]} */
  const runIds = [];
  /** @type {string | undefined} */
  let host;
  /** @type {string | undefined} */
  let tlsCert;
  /** @type {string | undefined} */
  let tlsKey;
  /** @type {string | undefined} */
  let tlsCa;
  /** @type {string | undefined} */
  let tokenRingFile;
  let insecure = false;
  let failover = false;
  /** @type {string[]} */
  const positional = [];
  /**
   * @type {(i: number) => string}
   */
  const valueOf = (i) => {
    if (i + 1 >= argv.length) throw input(RUN_SYNC_USAGE);
    return /** @type {string} */ (argv[i + 1]);
  };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = /** @type {string} */ (argv[i]);
    if (arg === '--config') { config = valueOf(i); i += 1; }
    else if (arg === '--file') { file = valueOf(i); i += 1; }
    else if (arg === '--node') { nodeId = valueOf(i); i += 1; }
    else if (arg === '--cursor') { cursor = valueOf(i); i += 1; }
    else if (arg === '--participant' || arg === '--participant-id') { participantId = valueOf(i); i += 1; }
    else if (arg === '--delivery-dir') { deliveryDirectory = valueOf(i); i += 1; }
    else if (arg === '--expected-writer') { expectedWriterNodeId = valueOf(i); i += 1; }
    else if (arg === '--epoch') {
      expectedEpoch = Number(valueOf(i)); i += 1;
      if (!Number.isSafeInteger(expectedEpoch) || expectedEpoch < 0) throw input(RUN_SYNC_USAGE);
    } else if (arg === '--port') {
      port = Number(valueOf(i)); i += 1;
      if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw input(RUN_SYNC_USAGE);
    } else if (arg === '--url') { url = valueOf(i); i += 1; }
    else if (arg === '--run') { run = valueOf(i); runIds.push(run); i += 1; }
    else if (arg === '--host') { host = valueOf(i); i += 1; }
    else if (arg === '--tls-cert') { tlsCert = valueOf(i); i += 1; }
    else if (arg === '--tls-key') { tlsKey = valueOf(i); i += 1; }
    else if (arg === '--tls-ca') { tlsCa = valueOf(i); i += 1; }
    else if (arg === '--token-ring') { tokenRingFile = valueOf(i); i += 1; }
    else if (arg === '--insecure') { insecure = true; }
    else if (arg === '--failover') { failover = true; }
    else if (typeof arg === 'string' && arg.startsWith('--')) throw input(RUN_SYNC_USAGE);
    else positional.push(arg);
  }
  const networkOnly = host !== undefined || tlsCert !== undefined || tlsKey !== undefined
    || tlsCa !== undefined || tokenRingFile !== undefined || insecure;
  if (verb === 'import') {
    if (positional.length || !file || expectedEpoch !== undefined || cursor !== undefined) throw input(RUN_SYNC_USAGE);
    if (port !== undefined || url !== undefined || run !== undefined || failover || networkOnly) throw input(RUN_SYNC_USAGE);
  } else if (verb === 'serve') {
    if (positional.length || file !== null || cursor !== undefined || expectedEpoch !== undefined
        || expectedWriterNodeId !== undefined || url !== undefined || run !== undefined || failover) {
      throw input(RUN_SYNC_USAGE);
    }
  } else if (verb === 'pull') {
    runId = run ?? null;
    if (positional.length || runId === null || !uuidPattern.test(runId) || !url
        || file !== null || cursor !== undefined || expectedEpoch !== undefined
        || expectedWriterNodeId !== undefined || port !== undefined || host !== undefined
        || tokenRingFile !== undefined) {
      throw input(RUN_SYNC_USAGE);
    }
  } else if (verb === 'watch') {
    if (positional.length || !url
        || file !== null || cursor !== undefined || expectedEpoch !== undefined
        || expectedWriterNodeId !== undefined || port !== undefined || host !== undefined
        || tokenRingFile !== undefined || failover) {
      throw input(RUN_SYNC_USAGE);
    }
    if (runIds.some((id) => !uuidPattern.test(id))) throw input(RUN_SYNC_USAGE);
  } else {
    if (positional.length !== 1) throw input(RUN_SYNC_USAGE);
    runId = /** @type {string} */ (positional[0]);
    if (port !== undefined || url !== undefined || run !== undefined || failover || networkOnly) throw input(RUN_SYNC_USAGE);
  }
  if (verb === 'export' && !file) throw input(RUN_SYNC_USAGE);
  if (verb === 'failover' && (nodeId === undefined || expectedEpoch === undefined || file !== null)) throw input(RUN_SYNC_USAGE);
  if (nodeId !== undefined) assertNodeId(nodeId, '--node');
  if (expectedWriterNodeId !== undefined) assertNodeId(expectedWriterNodeId, '--expected-writer');
  return {
    verb, runId, runIds, config, file, nodeId, cursor, participantId, deliveryDirectory,
    expectedWriterNodeId, expectedEpoch, port, url, failover,
    host, tlsCert, tlsKey, tlsCa, tokenRingFile, insecure,
  };
}

/**
 * @param {string} profile
 * @returns {Promise<SyncConnection>}
 */
async function defaultSyncConnect(profile) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(?:GH|GITHUB)_(?:ENTERPRISE_)?TOKEN$/i.test(key)));
  const { connectProjectClient } = await import('./project-reconnect.mjs');
  return connectProjectClient(profile, { env });
}

// Network verbs (serve/pull) authenticate with a bearer token resolved
// only from deps.token or the SILKA_SYNC_TOKEN environment variable —
// never from a profile file, never printed, never passed as a tool arg.
/**
 * @param {RunSyncCommandDeps} [deps]
 * @returns {string}
 */
function resolveSyncToken(deps = {}) {
  const value = (typeof deps.token === 'string' && deps.token) ? deps.token : process.env.SILKA_SYNC_TOKEN;
  if (typeof value !== 'string' || !value) {
    throw fail('E_POLICY', 'Sync network commands require the SILKA_SYNC_TOKEN environment variable; refusing without it.');
  }
  return value;
}

// CLI-layer TLS file reading: PEM files are read HERE and only buffers
// reach run-sync-server.mjs (the module never reads profile files for key
// material). Read failures are typed and never echo file contents.
// Completeness (key+cert pairing) is refused by the server/client
// normalizers, so a lone --tls-cert / --tls-key surfaces typed there.
/**
 * @param {string} file
 * @param {string} field
 * @returns {Buffer}
 */
function readSyncPemFile(file, field) {
  try { return fs.readFileSync(file); }
  catch { throw input('Cannot read sync TLS ' + field + ' file.'); }
}

/**
 * @param {ParsedSyncArgs} args
 * @returns {import('./run-sync-server.mjs').ServerTlsOptions | undefined}
 */
function resolveServeTls(args) {
  if (args.tlsCert === undefined && args.tlsKey === undefined && args.tlsCa === undefined) return undefined;
  return {
    ...(args.tlsKey !== undefined ? { key: readSyncPemFile(args.tlsKey, 'key') } : {}),
    ...(args.tlsCert !== undefined ? { cert: readSyncPemFile(args.tlsCert, 'cert') } : {}),
    ...(args.tlsCa !== undefined ? { ca: readSyncPemFile(args.tlsCa, 'ca') } : {}),
  };
}

// --insecure is client-side only (pull/watch) and maps onto the library
// TLS rule: it requests rejectUnauthorized:false, which the client refuses
// unless SILKA_SYNC_TLS_INSECURE=1 AND the target is loopback (non-loopback
// insecure is refused even then). A loud stderr warning fires here and the
// library warns again per connection via onWarning (wired to warn below).
// Without any tls material and without --insecure, undefined is returned
// and the client's URL policy refuses non-loopback targets (plaintext or
// bare https alike).
/**
 * @param {ParsedSyncArgs} args
 * @param {(line: string) => void} warn
 * @returns {import('./run-sync-server.mjs').ClientTlsOptions | undefined}
 */
function resolvePullTls(args, warn) {
  return resolveClientTls(args, warn, 'pull');
}

/**
 * @param {ParsedSyncArgs} args
 * @param {(line: string) => void} warn
 * @returns {import('./run-sync-server.mjs').ClientTlsOptions | undefined}
 */
function resolveWatchTls(args, warn) {
  return resolveClientTls(args, warn, 'watch');
}

/**
 * @param {ParsedSyncArgs} args
 * @param {(line: string) => void} warn
 * @param {string} verb
 * @returns {import('./run-sync-server.mjs').ClientTlsOptions | undefined}
 */
function resolveClientTls(args, warn, verb) {
  const hasMaterial = args.tlsCert !== undefined || args.tlsKey !== undefined || args.tlsCa !== undefined;
  if (!hasMaterial && !args.insecure) return undefined;
  if (args.insecure) {
    warn('WARNING: silka runs sync ' + verb + ' --insecure requests disabled TLS certificate verification (rejectUnauthorized=false): refused unless SILKA_SYNC_TLS_INSECURE=1 and the target is loopback; the server identity is NOT authenticated. Prefer --tls-ca wherever possible.');
  }
  return {
    ...(args.tlsCa !== undefined ? { ca: readSyncPemFile(args.tlsCa, 'ca') } : {}),
    ...(args.tlsCert !== undefined ? { cert: readSyncPemFile(args.tlsCert, 'cert') } : {}),
    ...(args.tlsKey !== undefined ? { key: readSyncPemFile(args.tlsKey, 'key') } : {}),
    ...(args.insecure ? { rejectUnauthorized: false } : {}),
  };
}

/**
 * @param {AbortSignal | undefined} abortSignal
 * @returns {Promise<void>}
 */
function waitForStopSignal(abortSignal) {
  if (abortSignal?.aborted) return Promise.resolve();
  return /** @type {Promise<void>} */ (new Promise((resolve) => {
    const signals = process.platform === 'win32' ? ['SIGINT', 'SIGTERM', 'SIGBREAK'] : ['SIGINT', 'SIGTERM'];
    const done = () => {
      for (const signal of signals) process.off(signal, done);
      abortSignal?.removeEventListener?.('abort', done);
      resolve();
    };
    for (const signal of signals) process.once(signal, done);
    abortSignal?.addEventListener?.('abort', done, { once: true });
  }));
}

/**
 * @param {string[]} argv
 * @param {RunSyncCommandDeps} [deps]
 * @returns {Promise<SyncCommandSummary>}
 */
export async function runSyncCommand(argv, deps = {}) {
  const args = parseSyncArgs(argv);
  // Sync is default-off (SILKA_RUN_SYNC): every verb refuses here while
  // the flag is unset, before any profile read, token read or import of
  // the server/loop modules below. Usage errors above stay usage errors.
  assertRunFeatureEnabled('sync');
  /**
   * @type {(line: string) => void}
   */
  const print = deps.print ?? ((line) => console.log(line));
  /**
   * @type {(line: string) => void}
   */
  const warn = deps.warn ?? ((line) => process.stderr.write(String(line) + '\n'));
  const profilePath = args.config ?? deps.profile ?? null;
  /** @type {SyncProfileConfig | null} */
  let config = deps.config ?? null;
  if (profilePath && !config) config = requireRunsProfile(profilePath);

  if (args.verb === 'serve') {
    if (args.insecure) {
      throw input('Sync serve --insecure is a client-side (pull) option only; refusing it on serve rather than silently ignoring it.');
    }
    // Auth: --token-ring (or deps.tokenRing) switches to per-client ring
    // auth and makes the legacy env token optional; without a ring the
    // env token is required exactly as before.
    const ringFile = args.tokenRingFile ?? deps.tokenRingFile;
    /** @type {import('./run-sync-server.mjs').TokenRingOption | undefined} */
    let tokenRingOption = deps.tokenRing;
    if (ringFile) {
      const { loadTokenRingFile } = await import('./run-sync-server.mjs');
      // Loaded and validated once at startup (fail fast on a bad file);
      // per request the getter stats the file (small operator file — one
      // stat per request) and re-reads/re-validates only on mtime/size
      // change. A reload failure fails closed (empty ring, so 401s)
      // instead of falling back to the legacy env token.
      /** @type {TokenRingCache} */
      let cache = { mtimeMs: null, size: null, ring: loadTokenRingFile(ringFile) };
      const initialStat = fs.statSync(ringFile);
      cache.mtimeMs = initialStat.mtimeMs;
      cache.size = initialStat.size;
      tokenRingOption = () => {
        try {
          const stat = fs.statSync(ringFile);
          if (stat.mtimeMs === cache.mtimeMs && stat.size === cache.size) return cache.ring;
          const ring = loadTokenRingFile(ringFile);
          cache = { mtimeMs: stat.mtimeMs, size: stat.size, ring };
          return ring;
        } catch { return {}; }
      };
    }
    const token = (tokenRingOption !== undefined)
      ? ((typeof deps.token === 'string' && deps.token) ? deps.token
        : (process.env.SILKA_SYNC_TOKEN || undefined))
      : resolveSyncToken(deps);
    const serveTls = resolveServeTls(args);
    const serveHost = args.host ?? '127.0.0.1';
    const { createSyncServer } = await import('./run-sync-server.mjs');
    /** @type {SyncConnection | null} */
    let connection = null;
    /** @type {import('./run-sync-server.mjs').SyncServerHandle | null} */
    let server = null;
    try {
      const configNodeId = config?.nodeId;
      const serverNodeId = args.nodeId ?? deps.nodeId
        ?? (typeof configNodeId === 'string' && NODE_ID_PATTERN.test(configNodeId) ? configNodeId : undefined);
      const deliveryDirectory = args.deliveryDirectory ?? deps.deliveryDirectory;
      if (deps.runs) {
        server = createSyncServer({
          runs: deps.runs, token, host: serveHost, port: args.port ?? 0,
          ...(tokenRingOption !== undefined ? { tokenRing: tokenRingOption } : {}),
          ...(serveTls !== undefined ? { tls: serveTls } : {}),
          ...(serverNodeId !== undefined ? { nodeId: serverNodeId } : {}),
          ...(deliveryDirectory !== undefined ? { deliveryDirectory } : {}),
          ...(deps.now !== undefined ? { now: deps.now } : {}),
          ...(deps.telemetry !== undefined ? { telemetry: deps.telemetry } : {}),
        });
      } else {
        if (deps.connect) {
          connection = await deps.connect({ profile: profilePath, config });
        } else {
          if (!profilePath) throw input(RUN_SYNC_USAGE);
          connection = await defaultSyncConnect(profilePath);
        }
        const call = connection.call;
        // Bridge adapter: the HTTP server drives the same bridge store the
        // file verbs use, through the existing sync MCP extras.
        /** @type {import('./run-sync-server.mjs').SyncHandlers} */
        const handlers = {
          exportPacket: (runId, o = {}) => call('silka_run_sync_export', {
            runId,
            ...(o.cursor !== undefined ? { cursor: o.cursor } : {}),
            ...(o.nodeId !== undefined ? { nodeId: o.nodeId } : {}),
            ...(deliveryDirectory !== undefined ? { deliveryDirectory } : {}),
          }),
          importPacket: (packet, o = {}) => call('silka_run_sync_import', {
            packet,
            ...(o.participantId !== undefined ? { participantId: o.participantId } : {}),
            ...(o.nodeId !== undefined ? { nodeId: o.nodeId } : {}),
            ...(deliveryDirectory !== undefined ? { deliveryDirectory } : {}),
          }),
          failoverPacket: (runId, o = {}) => {
            if (!o.toNodeId) throw input('Sync failover requires a target node (--node on serve, or toNodeId in the request).');
            return call('silka_run_sync_failover', { runId, ...o });
          },
        };
        server = createSyncServer({
          handlers, token, host: serveHost, port: args.port ?? 0,
          ...(tokenRingOption !== undefined ? { tokenRing: tokenRingOption } : {}),
          ...(serveTls !== undefined ? { tls: serveTls } : {}),
          ...(serverNodeId !== undefined ? { nodeId: serverNodeId } : {}),
        });
      }
      await server.listen();
      const summary = {
        verb: 'serve', url: server.url, host: serveHost, port: server.port,
        scheme: new URL(/** @type {string} */ (server.url)).protocol.replace(/:$/, ''),
      };
      print(JSON.stringify(summary));
      await waitForStopSignal(deps.abortSignal);
      return summary;
    } finally {
      await server?.close?.().catch(() => {});
      await connection?.close?.().catch(() => {});
    }
  }

  if (args.verb === 'pull') {
    const token = resolveSyncToken(deps);
    const clientTls = resolvePullTls(args, warn);
    const { fetchSyncPacket: networkFetchSyncPacket } = await import('./run-sync-server.mjs');
    const fetchPacket = deps.fetchSyncPacket ?? networkFetchSyncPacket;
    const packet = await fetchPacket({
      baseUrl: args.url, token, runId: /** @type {string} */ (args.runId),
      onWarning: deps.onWarning ?? ((line) => warn(line)),
      ...(clientTls !== undefined ? { tls: clientTls } : {}),
      ...(deps.fetch !== undefined ? { fetch: deps.fetch } : {}),
      ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
    });
    if (!packet || typeof packet !== 'object' || Array.isArray(packet) || packet.runId !== args.runId) {
      throw input('Sync pull returned a packet for a different run.');
    }
    const deliveryDirectory = args.deliveryDirectory ?? deps.deliveryDirectory;
    /** @type {SyncConnection | null} */
    let connection = null;
    try {
      /** @type {ImportRunResult} */
      let imported;
      /** @type {import('./persistent-runs.mjs').FailoverSyncResult | undefined} */
      let failoverResult;
      if (deps.runs) {
        imported = importRun(deps.runs, packet, {
          ...(args.nodeId !== undefined ? { nodeId: args.nodeId } : {}),
          ...(args.participantId !== undefined ? { participantId: args.participantId } : {}),
          ...(deliveryDirectory !== undefined ? { deliveryDirectory } : {}),
          ...(deps.now !== undefined ? { now: deps.now } : {}),
          ...(deps.telemetry !== undefined ? { telemetry: deps.telemetry } : {}),
        });
        if (args.failover) {
          const writer = deps.runs.writerState({ runId: /** @type {string} */ (args.runId) });
          const toNodeId = args.nodeId ?? writer?.nodeId;
          if (!toNodeId) throw input('Sync pull --failover requires the local node id (--node or a node-configured store).');
          failoverResult = failoverRun(deps.runs, /** @type {string} */ (args.runId), {
            toNodeId, expectedEpoch: writer.writeEpoch,
            ...(writer.writerNodeId ? { expectedWriterNodeId: writer.writerNodeId } : {}),
            ...(args.participantId !== undefined ? { participantId: args.participantId } : {}),
            ...(deps.now !== undefined ? { now: deps.now } : {}),
            ...(deps.telemetry !== undefined ? { telemetry: deps.telemetry } : {}),
          });
        }
      } else {
        if (deps.connect) {
          connection = await deps.connect({ profile: profilePath, config });
        } else {
          if (!profilePath) throw input(RUN_SYNC_USAGE);
          connection = await defaultSyncConnect(profilePath);
        }
        const call = connection.call;
        imported = /** @type {ImportRunResult} */ (await call('silka_run_sync_import', {
          packet,
          ...(args.nodeId !== undefined ? { nodeId: args.nodeId } : {}),
          ...(args.participantId !== undefined ? { participantId: args.participantId } : {}),
          ...(deliveryDirectory !== undefined ? { deliveryDirectory } : {}),
        }));
        if (args.failover) {
          const writer = /** @type {WriterStateSyncResult} */ (await call('silka_run_writer_state', { runId: args.runId }));
          const toNodeId = args.nodeId ?? writer?.nodeId;
          if (!toNodeId || !Number.isSafeInteger(writer?.writeEpoch)) {
            throw input('Sync pull --failover requires the local node id (--node or a node-configured store).');
          }
          failoverResult = /** @type {import('./persistent-runs.mjs').FailoverSyncResult} */ (await call('silka_run_sync_failover', {
            runId: args.runId, toNodeId, expectedEpoch: writer.writeEpoch,
            ...(writer.writerNodeId ? { expectedWriterNodeId: writer.writerNodeId } : {}),
            ...(args.participantId !== undefined ? { participantId: args.participantId } : {}),
          }));
        }
      }
      const summary = {
        verb: 'pull', runId: args.runId, imported,
        ...(failoverResult !== undefined ? { failover: failoverResult } : {}),
      };
      print(JSON.stringify(summary));
      return summary;
    } finally {
      await connection?.close?.().catch(() => {});
    }
  }

  if (args.verb === 'watch') {
    // Auto-sync loop (run-sync-loop.mjs): token env-only (deps.token in
    // tests, like serve/pull), refused before anything is printed or
    // connected when unset. --insecure is client-side only here too, with
    // the same loud warning as pull. Runs until SIGINT/abortSignal, like
    // serve; the startup line is printed once (never the token), the loop
    // converges in the background, and stop() leaves no writes behind.
    // Autosync is its own default-off flag on top of sync: refused here,
    // before the token read and before run-sync-loop.mjs is imported.
    assertRunFeatureEnabled('autosync');
    const token = resolveSyncToken(deps);
    const clientTls = resolveWatchTls(args, warn);
    const { validateSyncBaseUrl } = await import('./run-sync-server.mjs');
    validateSyncBaseUrl(/** @type {string} */ (args.url), { tls: clientTls });
    const { createRunSyncLoop, AUTOSYNC_FALLBACK_POLL_MS } = await import('./run-sync-loop.mjs');
    const configNodeId = config?.nodeId;
    const serverNodeId = args.nodeId ?? deps.nodeId
      ?? (typeof configNodeId === 'string' && NODE_ID_PATTERN.test(configNodeId) ? configNodeId : undefined);
    const deliveryDirectory = args.deliveryDirectory ?? deps.deliveryDirectory;
    const explicitRunIds = args.runIds ?? [];
    const discoveredProjectIds = /** @type {string[]} */ ([...new Set([
      config?.projectSessionId,
      typeof config?.runCompletion?.projectSessionId === 'string' ? config.runCompletion.projectSessionId : undefined,
      deps.projectSessionId,
    ].filter((v) => typeof v === 'string' && v))]);
    if (!explicitRunIds.length && !discoveredProjectIds.length) {
      throw input('Sync watch without --run requires a profile project (projectSessionId or runCompletion.projectSessionId) to discover tracked runs; refusing a whole-store scan.');
    }
    const loopBase = {
      ...(serverNodeId !== undefined ? { nodeId: serverNodeId } : {}),
      ...(args.participantId !== undefined ? { participantId: args.participantId } : {}),
      ...(deliveryDirectory !== undefined ? { deliveryDirectory } : {}),
      ...(explicitRunIds.length ? { runIds: explicitRunIds } : { projectSessionIds: discoveredProjectIds }),
      ...(deps.now !== undefined ? { now: deps.now } : {}),
      ...(deps.telemetry !== undefined ? { telemetry: deps.telemetry } : {}),
      ...(deps.wake !== undefined ? { wake: deps.wake } : {}),
      ...(deps.timers !== undefined ? { timers: deps.timers } : {}),
      remote: {
        baseUrl: args.url, token,
        onWarning: deps.onWarning ?? ((line) => warn(line)),
        ...(clientTls !== undefined ? { tls: clientTls } : {}),
        ...(deps.fetchSyncPacket !== undefined ? { fetchSyncPacket: deps.fetchSyncPacket } : {}),
        ...(deps.pushSyncPacket !== undefined ? { pushSyncPacket: deps.pushSyncPacket } : {}),
        ...(deps.remoteFailover !== undefined ? { remoteFailover: deps.remoteFailover } : {}),
        ...(deps.fetch !== undefined ? { fetch: deps.fetch } : {}),
        ...(deps.fetchImpl !== undefined ? { fetchImpl: deps.fetchImpl } : {}),
        ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
      },
    };
    /** @type {SyncConnection | null} */
    let connection = null;
    /** @type {import('./run-sync-loop.mjs').SyncLoopHandle | null} */
    let loop = null;
    try {
      if (deps.runs) {
        loop = createRunSyncLoop({
          ...loopBase, runs: deps.runs,
          ...((deps.runsDirectory ?? deps.storeDirectory)
            ? { storeDirectory: deps.runsDirectory ?? deps.storeDirectory } : {}),
        });
      } else {
        if (deps.connect) {
          connection = await deps.connect({ profile: profilePath, config });
        } else {
          if (!profilePath) throw input(RUN_SYNC_USAGE);
          connection = await defaultSyncConnect(profilePath);
        }
        // Bridge-owned store in another process on this host: fs.watch on
        // the default runs directory is the wake source (mirror of
        // watchMission), overridable via deps.runsDirectory in tests.
        loop = createRunSyncLoop({
          ...loopBase, call: connection.call,
          storeDirectory: deps.runsDirectory ?? deps.storeDirectory
            ?? path.join(silkaConfigDir(), 'persistent-runs'),
        });
      }
      const summary = {
        verb: 'watch', url: args.url, runs: [...explicitRunIds],
        ...(explicitRunIds.length ? {} : { projectSessionIds: discoveredProjectIds }),
        scheme: new URL(/** @type {string} */ (args.url)).protocol.replace(/:$/, ''),
        fallbackMs: AUTOSYNC_FALLBACK_POLL_MS,
      };
      print(JSON.stringify(summary));
      loop.start();
      await waitForStopSignal(deps.abortSignal);
      await loop.stop();
      return { ...summary, state: loop.state() };
    } finally {
      await loop?.stop().catch(() => {});
      await connection?.close?.().catch(() => {});
    }
  }

  /** @type {SyncConnection | null} */
  let connection = null;
  try {
    if (deps.connect) {
      connection = await deps.connect({ profile: profilePath, config });
    } else {
      if (!profilePath) throw input(RUN_SYNC_USAGE);
      connection = await defaultSyncConnect(profilePath);
    }
    const call = connection.call;
    if (args.verb === 'export') {
      const packet = /** @type {SyncPacket} */ (await call('silka_run_sync_export', {
        runId: args.runId,
        ...(args.nodeId !== undefined ? { nodeId: args.nodeId } : {}),
        ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
        ...(args.deliveryDirectory !== undefined ? { deliveryDirectory: args.deliveryDirectory } : {}),
      }));
      fs.mkdirSync(path.dirname(path.resolve(/** @type {string} */ (args.file))), { recursive: true, mode: 0o700 });
      fs.writeFileSync(/** @type {string} */ (args.file), JSON.stringify(packet, null, 2) + '\n', { mode: 0o600 });
      const summary = {
        verb: 'export', runId: packet.runId, file: args.file,
        stateHash: packet.stateHash ?? null,
        eventCount: packet.sync?.eventCount ?? packet.events?.length ?? null,
        writeEpoch: packet.sync?.writeEpoch ?? null,
        writerNodeId: packet.sync?.writerNodeId ?? null,
      };
      print(JSON.stringify(summary));
      return summary;
    }
    if (args.verb === 'import') {
      /** @type {SyncPacket} */
      let packet;
      try { packet = JSON.parse(fs.readFileSync(/** @type {string} */ (args.file), 'utf8')); }
      catch { throw input('Sync packet file is not valid JSON.'); }
      const result = /** @type {SyncCommandSummary} */ (await call('silka_run_sync_import', {
        packet,
        ...(args.nodeId !== undefined ? { nodeId: args.nodeId } : {}),
        ...(args.participantId !== undefined ? { participantId: args.participantId } : {}),
        ...(args.deliveryDirectory !== undefined ? { deliveryDirectory: args.deliveryDirectory } : {}),
      }));
      print(JSON.stringify(result));
      return result;
    }
    const result = /** @type {SyncCommandSummary} */ (await call('silka_run_sync_failover', {
      runId: args.runId, toNodeId: args.nodeId, expectedEpoch: args.expectedEpoch,
      ...(args.expectedWriterNodeId !== undefined ? { expectedWriterNodeId: args.expectedWriterNodeId } : {}),
      ...(args.participantId !== undefined ? { participantId: args.participantId } : {}),
    }));
    print(JSON.stringify(result));
    return result;
  } finally {
    await connection?.close?.().catch(() => {});
  }
}

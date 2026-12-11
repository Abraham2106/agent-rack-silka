import http from 'node:http';
import { escapeHtml, TRACE_CATEGORIES } from './trace.mjs';
import { redactSecrets } from './redact.mjs';
import { isLoopbackHost } from './run-sync-server.mjs';

// Static web dashboard over rackSnapshot (MISSION §7.12 web slice, smallest
// honest): a self-contained HTML page rendered VERBATIM from a snapshot
// produced by rack-view.mjs — zero new aggregation logic here. Inline CSS
// only, NO external assets or URLs, NO framework, and NO JavaScript at all:
// auto-refresh, when requested, is a <meta http-equiv="refresh"> only.
//
// Honest refresh semantics: a static file:// page is point-in-time. Without
// a server nothing can regenerate it; meta-refresh can only reload the file
// itself from disk (useful only if something else rewrites the file). Live
// mode is `silka rack serve` below: loopback-only HTTP that regenerates
// rackSnapshot on EVERY request (no snapshot is cached across requests).
//
// Loopback trust boundary (serve mode): there is deliberately NO bearer
// token in this slice. The bind is loopback-only and construction refuses
// any non-loopback host with E_POLICY, exactly like the plaintext sync
// server. Any local process can therefore GET /, /healthz and
// /snapshot.json; the latter exposes run ids / receipt ids to local
// processes — the same trust boundary as reading the local run-store files
// directly. Do not extend this beyond loopback without authentication.
//
// Determinism + honesty: output depends only on the snapshot argument
// (generatedAt comes FROM the snapshot; this module never reads a clock),
// so the same snapshot renders byte-identical HTML. Reported tokens are
// rendered as reported; null stays the word 'unmeasurable', never 0. A null
// checkpoint total stays an em dash, never an invented number. All dynamic
// text goes through the repo escape approach from trace.mjs (escapeHtml,
// with redactSecrets first, like trace.mjs escText). The dashboard is
// READ-ONLY: it links nowhere and offers no write actions.

/**
 * @typedef {{ [key: string]: unknown }} LooseObject
 * @typedef {Error & { code: string, [key: string]: unknown }} CodedError
 * @typedef {import('./rack-view.mjs').RackSnapshot} RackSnapshot
 * @typedef {import('./rack-view.mjs').RackMission} RackMission
 * @typedef {() => (Promise<RackSnapshot | null | undefined> | RackSnapshot | null | undefined)} SnapshotFn
 * @typedef {{ snapshot?: SnapshotFn, host?: string, port?: number, refreshMs?: number, title?: string }} RackDashboardServerOpts
 * @typedef {{ listen: () => Promise<RackDashboardServerHandle>, close: () => Promise<void>, url: string | null, port: number, address: () => import('node:net').AddressInfo | string | null, server: import('node:http').Server }} RackDashboardServerHandle
 */

/** @type {(code: string, message: string, extra?: Record<string, unknown>) => CodedError} */
const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code }, extra);
/** @type {(message?: string) => CodedError} */
const input = (message = 'Invalid rack dashboard arguments.') => fail('E_INPUT', message);
/** @type {(message: string) => CodedError} */
const policy = (message) => fail('E_POLICY', message);

/**
 * @param {unknown} value
 * @returns {string}
 */
function esc(value) {
  return escapeHtml(redactSecrets(String(value ?? '')));
}
/**
 * @param {unknown} value
 * @returns {string}
 */
function numOrDash(value) {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '—';
}
/**
 * @param {unknown} value
 * @returns {string}
 */
function textOrDash(value) {
  return value === null || value === undefined || value === '' ? '—' : String(value);
}
/**
 * @param {number} value
 * @returns {number}
 */
function roundMs(value) {
  return Math.round(value * 100) / 100;
}
/**
 * @param {unknown} value
 * @returns {string}
 */
function fmtWallMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  if (value < 1000) return `${Math.round(value)}ms`;
  if (value < 60_000) return `${Math.round(value / 1000)}s`;
  if (value < 3_600_000) return `${Math.round(value / 60_000)}m`;
  return `${(value / 3_600_000).toFixed(1)}h`;
}
/**
 * @param {unknown} value
 * @returns {string}
 */
function fmtMs(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `${roundMs(value)} ms` : '—';
}
/**
 * @param {LooseObject | null | undefined} mission
 * @returns {string}
 */
function tokensText(mission) {
  const spend = /** @type {{ tokensReported?: unknown } | null | undefined} */ (mission?.spend);
  const budget = /** @type {{ dimensions?: { tokens?: { spent?: unknown } | null } | null } | null | undefined} */ (mission?.budget);
  const reported = spend?.tokensReported
    ?? budget?.dimensions?.tokens?.spent ?? null;
  return reported === null || reported === undefined ? 'unmeasurable' : String(reported);
}
/**
 * @param {unknown} state
 * @returns {string}
 */
function stateClass(state) {
  const cleaned = String(state ?? 'unknown').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || 'unknown';
}
/**
 * @param {number | undefined} refreshMs
 * @returns {number | undefined}
 */
function validateRefreshMs(refreshMs) {
  if (refreshMs === undefined) return undefined;
  if (!Number.isSafeInteger(refreshMs) || refreshMs < 1) throw input('Invalid rack dashboard refreshMs.');
  return refreshMs;
}

const DASHBOARD_CSS = [
  'body{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:13px;margin:24px;color:#1a1a1a;background:#fbfbf9}',
  'h1{font-size:18px}h2{font-size:14px;margin:18px 0 4px}',
  '.digest,.note{color:#555}',
  'table{border-collapse:collapse;margin:8px 0 16px}',
  'th,td{border:1px solid #ddd;padding:4px 8px;text-align:left;vertical-align:top}',
  'th{background:#f0efe9;font-weight:600;white-space:nowrap}',
  '.detail td{color:#444;background:#f7f6f1;word-break:break-all}',
  '.chip{display:inline-block;padding:1px 6px;border-radius:8px;background:#e8e6df;white-space:nowrap}',
  '.state-waiting-decision{background:#fde68a}.state-paused-budget{background:#fecaca}',
  '.state-complete{background:#bbf7d0}.state-halted{background:#e9d5ff}',
  '.state-waiting-worker{background:#bfdbfe}.state-ready{background:#d9f99d}',
  '.state-held{background:#fed7aa}.state-needs-correction{background:#fecaca}',
  '.run{word-break:break-all}.project{word-break:break-all;max-width:220px}',
].join('\n');

/**
 * @param {LooseObject | null | undefined} mission
 * @returns {string}
 */
function missionDetailText(mission) {
  /** @type {string[]} */
  const parts = [];
  const participants = /** @type {LooseObject[]} */ (Array.isArray(mission?.participants) ? mission.participants : []);
  parts.push(participants.length
    ? `participants: ${participants.map((p) => `${textOrDash(p?.participantId)}`
      + `${p?.role ? ` (${textOrDash(p.role)})` : ''}`
      + `${typeof p?.lastSeenAgoMs === 'number' && Number.isFinite(p.lastSeenAgoMs) ? ` ${fmtWallMs(p.lastSeenAgoMs)} ago` : ''}`).join(', ')}`
    : 'participants: —');
  const dims = /** @type {Record<string, { state?: unknown } | undefined>} */ (/** @type {{ dimensions?: unknown } | null | undefined} */ (mission?.budget)?.dimensions ?? {});
  const dimStates = ['turns', 'wall', 'tokens']
    .map((name) => `${name}=${textOrDash(dims[name]?.state)}`);
  parts.push(`budget: ${dimStates.join(' ')}`);
  const receipts = /** @type {LooseObject[]} */ (Array.isArray(mission?.receipts) ? mission.receipts : []);
  parts.push(receipts.length
    ? `receipts: ${receipts.map((r) => `${textOrDash(r?.eventId)}`
      + `${r?.sessionId ? ` session=${textOrDash(r.sessionId)}` : ''}`
      + `${r?.turn !== null && r?.turn !== undefined ? ` turn=${textOrDash(r.turn)}` : ''}`
      + `${r?.status ? ` ${textOrDash(r.status)}` : ''}`).join(', ')}`
    : 'receipts: —');
  if (mission?.holderId) parts.push(`holder: ${textOrDash(mission.holderId)}`);
  if (mission?.halted) parts.push('halted (advancement stopped)');
  return parts.map(esc).join(' · ');
}

/**
 * @param {RackMission | LooseObject | null | undefined} mission
 * @returns {string[]}
 */
function missionRowHtml(mission) {
  const m = /** @type {LooseObject} */ (mission && typeof mission === 'object' ? mission : {});
  const runId = textOrDash(m.runId);
  const short = runId === '—' ? '—' : runId.slice(0, 8);
  const project = textOrDash(m.projectName ?? m.projectSessionId ?? m.projectId);
  const state = textOrDash(m.state);
  const participants = /** @type {LooseObject[]} */ (Array.isArray(m.participants) ? m.participants : []);
  const checkpointsObj = /** @type {{ settled?: unknown, total?: unknown } | null | undefined} */ (m.checkpoints);
  const settled = checkpointsObj?.settled;
  const total = checkpointsObj?.total;
  const spendObj = /** @type {{ turns?: unknown, wallMs?: unknown } | null | undefined} */ (m.spend);
  const checkpoints = `${numOrDash(settled)}/${numOrDash(total)}`;
  const last = m.lastActivityAt ? String(m.lastActivityAt).slice(0, 16).replace('T', ' ') : '—';
  const cells = [
    `<td class="run" title="${esc(runId)}">${esc(short)}</td>`,
    `<td class="project">${esc(project)}</td>`,
    `<td><span class="chip state-${stateClass(m.state)}">${esc(state)}</span></td>`,
    `<td>${numOrDash(m.priority)}</td>`,
    `<td>${numOrDash(m.effectivePriority)}</td>`,
    `<td>${esc(textOrDash(m.holderId))}</td>`,
    `<td>${participants.length}</td>`,
    `<td>${esc(checkpoints)}</td>`,
    `<td>${numOrDash(spendObj?.turns)}</td>`,
    `<td>${esc(fmtWallMs(spendObj?.wallMs))}</td>`,
    `<td class="tokens">${esc(tokensText(m))}</td>`,
    `<td>${numOrDash(m.pendingFollowups)}</td>`,
    `<td>${esc(last)}</td>`,
  ];
  return [
    `<tr>${cells.join('')}</tr>`,
    `<tr class="detail"><td colspan="13">${missionDetailText(m)}</td></tr>`,
  ];
}

/**
 * @param {LooseObject | null | undefined} trace
 * @returns {string}
 */
function traceRowHtml(trace) {
  const t = /** @type {LooseObject} */ (trace && typeof trace === 'object' ? trace : {});
  const runId = textOrDash(t.runId);
  const costByCategory = /** @type {Record<string, unknown>} */ (t.costMsByCategory ?? {});
  const span = /** @type {{ startedAt?: unknown, endedAt?: unknown, totalMs?: unknown } | null | undefined} */ (t.span);
  const cats = TRACE_CATEGORIES
    .filter((c) => typeof costByCategory[c] === 'number' && /** @type {number} */ (costByCategory[c]) > 0)
    .map((c) => `${c}=${fmtMs(costByCategory[c])}`)
    .join(', ');
  const cells = [
    `<td class="run" title="${esc(runId)}">${esc(runId === '—' ? '—' : runId.slice(0, 8))}</td>`,
    `<td>${esc(textOrDash(span?.startedAt))}</td>`,
    `<td>${esc(textOrDash(span?.endedAt))}</td>`,
    `<td>${esc(fmtMs(span?.totalMs))}</td>`,
    `<td>${numOrDash(t.steps)}</td>`,
    `<td>${numOrDash(t.errors)}</td>`,
    `<td>${esc(cats || '—')}</td>`,
  ];
  return `<tr>${cells.join('')}</tr>`;
}

/**
 * Render a rackSnapshot (from rack-view.mjs) as one self-contained static
 * HTML page: inline CSS only, zero JavaScript, no external assets. Missions
 * and traces render in snapshot order. `refreshMs`, when set, emits a meta
 * refresh (seconds, rounded) and no other refresh mechanism. Deterministic:
 * identical snapshot + options produce byte-identical HTML.
 * @param {RackSnapshot | null | undefined} snapshot
 * @param {{ title?: string, refreshMs?: number }} [opts]
 * @returns {string}
 */
export function rackDashboardHtml(snapshot, { title = 'Silka rack dashboard', refreshMs } = {}) {
  const validatedRefreshMs = validateRefreshMs(refreshMs);
  const refreshSeconds = validatedRefreshMs === undefined
    ? undefined : Math.max(1, Math.round(validatedRefreshMs / 1000));
  if (typeof title !== 'string' || !title) throw input('Invalid rack dashboard title.');
  const totals = /** @type {{ missions?: unknown, activeWorkers?: unknown, errors?: unknown, halted?: unknown }} */ (snapshot?.totals && typeof snapshot.totals === 'object' ? snapshot.totals : {});
  const missions = Array.isArray(snapshot?.missions) ? snapshot.missions : [];
  const traces = Array.isArray(snapshot?.traces) ? snapshot.traces : [];
  const lines = [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    ...(refreshSeconds === undefined ? [] : [`<meta http-equiv="refresh" content="${refreshSeconds}">`]),
    `<title>${esc(title)}</title>`,
    `<style>${DASHBOARD_CSS}</style>`,
    '</head>',
    '<body>',
    `<h1>${esc(title)}</h1>`,
    `<p class="digest">generated ${esc(textOrDash(snapshot?.generatedAt))} · `
      + `missions=${numOrDash(totals.missions)} activeWorkers=${numOrDash(totals.activeWorkers)} `
      + `errors=${numOrDash(totals.errors)} halted=${numOrDash(totals.halted)}</p>`,
    '<p class="note">Read-only point-in-time rendering of the rack snapshot; nothing here links out or changes state. '
      + (refreshSeconds === undefined
        ? 'Serve mode (silka rack serve) regenerates this page on every request; a static file cannot refresh itself.'
        : 'Meta refresh reloads this page periodically; serve mode regenerates the snapshot on every request.')
      + '</p>',
    '<h2>Missions</h2>',
    '<table>',
    '<thead><tr><th>Run</th><th>Project</th><th>State</th><th>Priority</th><th>Effective</th>'
      + '<th>Holder</th><th>Present</th><th>Checkpoints</th><th>Turns</th><th>Wall</th><th>Tokens</th>'
      + '<th>Pending</th><th>Last activity</th></tr></thead>',
    '<tbody>',
  ];
  if (!missions.length) lines.push('<tr><td colspan="13">No missions.</td></tr>');
  for (const mission of missions) lines.push(...missionRowHtml(mission));
  lines.push('</tbody>', '</table>', '<h2>Traces</h2>');
  if (!traces.length) {
    lines.push('<p>No traces.</p>');
  } else {
    lines.push(
      '<table>',
      '<thead><tr><th>Run</th><th>Started</th><th>Ended</th><th>Span</th><th>Steps</th><th>Errors</th>'
        + '<th>Cost by category</th></tr></thead>',
      '<tbody>',
    );
    for (const trace of traces) lines.push(traceRowHtml(trace));
    lines.push('</tbody>', '</table>');
  }
  lines.push('</body>', '</html>', '');
  return lines.join('\n');
}

// --- Loopback serve mode ----------------------------------------------------
// createRackDashboardServer({snapshot, host='127.0.0.1', port=0, refreshMs?,
//   title?}) — `snapshot` is an async () => rackSnapshot(...) function called
// fresh on every GET / and GET /snapshot.json (never cached across requests;
// refreshMs only becomes the meta-refresh hint in the served HTML). Routes:
//   GET /             -> rackDashboardHtml(fresh snapshot)
//   GET /healthz      -> {ok:true} (liveness only, like the sync server)
//   GET /snapshot.json-> the raw fresh snapshot JSON (loopback trust boundary
//                        documented in the module header)
// Unknown paths refuse 404 E_NOT_FOUND; known paths with a non-GET method
// refuse 405 E_METHOD_NOT_ALLOWED. Returns {listen(), close(), url, port,
// address(), server} like createSyncServer in run-sync-server.mjs.
/**
 * @param {RackDashboardServerOpts} [opts]
 * @returns {RackDashboardServerHandle}
 */
export function createRackDashboardServer(opts = {}) {
  const { snapshot, host = '127.0.0.1', port = 0, refreshMs, title } = opts ?? {};
  if (typeof snapshot !== 'function') throw input('Rack dashboard server needs a snapshot function.');
  if (!isLoopbackHost(host)) {
    throw policy('Rack dashboard server binds loopback only (127.0.0.1, ::1 or localhost); refusing a non-loopback bind.');
  }
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw input('Invalid rack dashboard server port.');
  validateRefreshMs(refreshMs);
  if (title !== undefined && (typeof title !== 'string' || !title)) throw input('Invalid rack dashboard title.');

  /**
   * @param {import('node:http').ServerResponse} res
   * @param {number} status
   * @param {unknown} value
   * @returns {void}
   */
  function sendJson(res, status, value) {
    const payload = JSON.stringify(value);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(payload),
    });
    res.end(payload);
  }
  /**
   * @param {import('node:http').ServerResponse} res
   * @param {number} status
   * @param {string} code
   * @param {string} message
   * @returns {void}
   */
  function sendError(res, status, code, message) {
    sendJson(res, status, { error: { code, message: redactSecrets(String(message)) } });
  }
  /**
   * @param {import('node:http').ServerResponse} res
   * @param {number} status
   * @param {string} html
   * @returns {void}
   */
  function sendHtml(res, status, html) {
    res.writeHead(status, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(html),
    });
    res.end(html);
  }

  const knownPaths = new Set(['/', '/healthz', '/snapshot.json']);
  /** @type {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>} */
  const onRequest = async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      if (!knownPaths.has(pathname)) {
        sendError(res, 404, 'E_NOT_FOUND', 'Rack dashboard route not found.');
        req.resume();
        return;
      }
      if (req.method !== 'GET') {
        res.setHeader('allow', 'GET');
        sendError(res, 405, 'E_METHOD_NOT_ALLOWED', 'Rack dashboard routes are GET only.');
        req.resume();
        return;
      }
      if (pathname === '/healthz') {
        sendJson(res, 200, { ok: true });
        return;
      }
      const fresh = await snapshot();
      if (pathname === '/snapshot.json') {
        sendJson(res, 200, fresh ?? null);
        return;
      }
      sendHtml(res, 200, rackDashboardHtml(fresh, {
        ...(title !== undefined ? { title } : {}),
        ...(refreshMs !== undefined ? { refreshMs } : {}),
      }));
    } catch (err) {
      if (res.headersSent) { res.destroy(); return; }
      const errLike = /** @type {{ code?: unknown, message?: unknown } | null | undefined} */ (err);
      const code = typeof errLike?.code === 'string' && /^E_[A-Z_]+$/.test(errLike.code) ? errLike.code : 'E_INTERNAL';
      const status = code === 'E_INPUT' ? 400
        : code === 'E_POLICY' ? 403
          : code === 'E_NOT_FOUND' ? 404 : 500;
      try {
        sendError(res, status, code, status >= 500 ? 'Rack dashboard request failed.' : String(errLike?.message ?? 'Rack dashboard request failed.'));
      } catch { /* socket already gone */ }
    }
  };

  const httpServer = http.createServer(onRequest);
  let boundPort = port;
  let listening = false;
  const handle = {
    get url() {
      if (!listening) return null;
      const shown = host === '::1' ? '[::1]' : host;
      return `http://${shown}:${boundPort}`;
    },
    get port() { return boundPort; },
    address: () => httpServer.address(),
    server: httpServer,
    async listen() {
      if (listening) return handle;
      await /** @type {Promise<void>} */ (new Promise((resolve, reject) => {
        /**
         * @param {Error} err
         * @returns {void}
         */
        const onError = (err) => { httpServer.off('listening', onListening); reject(err); };
        const onListening = () => { httpServer.off('error', onError); resolve(); };
        httpServer.once('error', onError);
        httpServer.once('listening', onListening);
        httpServer.listen(port, host);
      }));
      listening = true;
      const address = httpServer.address();
      if (address && typeof address === 'object') boundPort = address.port;
      return handle;
    },
    async close() {
      if (!listening) return;
      listening = false;
      await /** @type {Promise<void>} */ (new Promise((resolve) => {
        httpServer.close(() => resolve());
        // Do not let keep-alive sockets hold the close (or a test) open.
        httpServer.closeAllConnections?.();
      }));
    },
  };
  return handle;
}

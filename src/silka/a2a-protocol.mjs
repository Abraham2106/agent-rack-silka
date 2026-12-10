import { createHash, randomUUID } from 'node:crypto';
import { PRESENCE_TTL_MS, RUN_ROLES } from './persistent-runs.mjs';
import { redactSecrets } from './redact.mjs';

// Agent-to-agent protocol (MISSION §7.14 smallest honest slice): an open,
// minimal, VERSIONED protocol as an executable contract in code — typed
// message schemas plus a thin in-process transport. It is NOT a network
// service: the run journal (persistent-runs.mjs inbox/events) is the ONLY
// durable log and the ONLY transport in this slice. send() appends one
// participant event whose text is the encoded envelope, through the existing
// send()/once() machinery with operation-id = message id, so redelivery
// dedupes by the existing operations claim (no new table, no second bus).
// Cross-node movement reuses run-sync packets unchanged: participant events
// adopt generically on import, so A2A messages sync with their run.
//
// Kind set (closed), each justified by the existing Silka flow it wraps:
//   discover  presence/capabilities announcement — wraps heartbeatPresence +
//             listPresence reads (multiplayer slice).
//   delegate  a task offer — wraps the supervisor checkpoint delegation
//             fields, but creates NO reservation and NO worker until accepted.
//   accept /  negotiation answers bound to one delegate offer — mirror the
//   reject    acceptDecision one-time operations claim, keyed by offer id.
//   result    terminal outcome — references a runtime receipt eventId ONLY;
//             bodies/evidence are resolved via runs.evidence(), never carried.
//   question  worker -> coordinator ask — wraps the send({to:'dot'}) flow
//             that queueDotMessage + replyWorker already implement.
//   decision  coordinator answer — references the question journal eventId
//             (the exact id replyWorker consumes) plus its answer eventId.
//
// Delivery honesty: at-least-once is preserved because the journal is
// append-only and cursors are caller state. A2AMailbox.poll() returns a
// cursor string; re-polling from an older cursor REPLAYS messages (this
// module stores no read receipts server-side). Consumers dedupe by message
// id with dedupeById(). Idempotent send: operation-id = envelope id, so the
// same message sent twice lands once (send() also pre-scans and reports
// replayed=true).
//
// Version policy (explicit, never best-effort): version must be exactly 1.
// An integer version > 1 fails E_VERSION; a missing/non-integer/<1 version,
// an unknown kind, a wrong protocol tag, or any schema violation fails
// E_INPUT — always before any write, so refusals leave the store untouched.
//
// Capability attestation honesty: presence meta is a CLOSED
// {clientName?,cursor?} bag in persistent-runs (validated at heartbeat), so
// capabilities cannot ride meta today. discover() therefore DERIVES them:
// authoritative per-run grants first, then legacy-owner (no grants), then the
// self-declared presence role, then a viewer baseline — each row names its
// capabilitySource. Forward-compatible: if meta ever gains capabilities,
// discover() reads them (source 'presence-meta'); until then no participant
// can self-attest capabilities through the store.

export const A2A_PROTOCOL = 'silka-a2a';
export const A2A_VERSION = 1;
export const A2A_KINDS = Object.freeze([
  'discover', 'delegate', 'accept', 'reject', 'result', 'question', 'decision',
]);
export const A2A_TEXT_PREFIX = 'silka-a2a:v1:';

const A2A_TEXT_RE = /^silka-a2a:v(\d+):/;
const uuidPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const tokenPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const nodeIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const capabilityPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$/;
const aliasPattern = /^[a-z][a-z0-9-]{0,63}$/;
const idempotencyKeyPattern = /^[A-Za-z0-9_.:-]{1,128}$/;
const ENVELOPE_KEYS = ['protocol', 'version', 'id', 'kind', 'from', 'to', 'runId',
  'projectSessionId', 'replyTo', 'payload', 'sentAt', 'expiresAt'];
const MAX_ENVELOPE_CHARS = 10000;
const MAX_TEXT_CHARS = 12000;

const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code }, extra);
const input = (message = 'Invalid A2A message.') => fail('E_INPUT', message);
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isUuid = (value) => typeof value === 'string' && uuidPattern.test(value);
const isIsoStamp = (value) => typeof value === 'string' && value.length >= 1 && value.length <= 64
  && Number.isFinite(Date.parse(value));
const closedKeys = (obj, allow) => isPlainObject(obj)
  && Object.keys(obj).every((key) => allow.includes(key));

function assertTextField(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw input();
  return redactSecrets(value.trim());
}
function optionalTextField(value, max) {
  if (value === undefined) return undefined;
  return assertTextField(value, max);
}

// Per-kind payload schemas (closed objects; free text redacted with
// redactSecrets BEFORE encoding — the send() convention — so secrets never
// reach the journal and the encoded JSON stays valid). Anything outside the
// closed set, including artifact bodies on any kind, is E_INPUT.
function normalizePayload(kind, payload) {
  if (!isPlainObject(payload)) throw input('A2A payload must be an object.');
  if (kind === 'discover') {
    if (!closedKeys(payload, ['capabilities', 'query'])) throw input();
    const out = {};
    if (payload.capabilities !== undefined) {
      if (!Array.isArray(payload.capabilities) || payload.capabilities.length > 16
          || payload.capabilities.some((cap) => typeof cap !== 'string' || !capabilityPattern.test(cap))) throw input();
      out.capabilities = [...payload.capabilities];
    }
    const query = optionalTextField(payload.query, 512);
    if (query !== undefined) out.query = query;
    return out;
  }
  if (kind === 'delegate') {
    if (!closedKeys(payload, ['task', 'acceptance', 'role', 'access', 'workspace', 'idempotencyKey', 'budget'])) throw input();
    const task = assertTextField(payload.task, 4000);
    const acceptance = assertTextField(payload.acceptance, 2000);
    const role = payload.role ?? 'implement';
    const access = payload.access ?? (role === 'review' ? 'read-only' : 'workspace-write');
    if (!['plan', 'implement', 'review'].includes(role)
        || !['read-only', 'workspace-write'].includes(access)
        || (role === 'review' && access !== 'read-only')) throw input();
    if (payload.workspace !== undefined
        && (typeof payload.workspace !== 'string' || !aliasPattern.test(payload.workspace))) throw input();
    if (payload.idempotencyKey !== undefined
        && (typeof payload.idempotencyKey !== 'string' || !idempotencyKeyPattern.test(payload.idempotencyKey))) throw input();
    let budget;
    if (payload.budget !== undefined) {
      if (!closedKeys(payload.budget, ['maxTurns', 'maxWallMs'])) throw input();
      budget = {};
      for (const key of ['maxTurns', 'maxWallMs']) {
        if (payload.budget[key] !== undefined) {
          if (!Number.isSafeInteger(payload.budget[key]) || payload.budget[key] < 1) throw input();
          budget[key] = payload.budget[key];
        }
      }
    }
    return {
      task, acceptance, role, access,
      ...(payload.workspace !== undefined ? { workspace: payload.workspace } : {}),
      ...(payload.idempotencyKey !== undefined ? { idempotencyKey: payload.idempotencyKey } : {}),
      ...(budget ? { budget } : {}),
    };
  }
  if (kind === 'accept') {
    if (!closedKeys(payload, ['note'])) throw input();
    const note = optionalTextField(payload.note, 512);
    return note === undefined ? {} : { note };
  }
  if (kind === 'reject') {
    if (!closedKeys(payload, ['reason'])) throw input();
    const reason = optionalTextField(payload.reason, 512);
    return reason === undefined ? {} : { reason };
  }
  if (kind === 'result') {
    // Strictest convention in the store (sync packets + contract schemas are
    // closed; approvals hash targets instead of storing them): a result may
    // carry ONLY a receipt reference. Artifact bodies, evidence blobs and
    // any other extra key are refused outright — never stored, never echoed.
    if (!closedKeys(payload, ['receiptEventId', 'status', 'summary'])) throw input();
    if (!isUuid(payload.receiptEventId)) throw input();
    if (payload.status !== undefined && !['completed', 'failed', 'cancelled'].includes(payload.status)) throw input();
    const summary = optionalTextField(payload.summary, 512);
    return {
      receiptEventId: payload.receiptEventId,
      ...(payload.status !== undefined ? { status: payload.status } : {}),
      ...(summary !== undefined ? { summary } : {}),
    };
  }
  if (kind === 'question') {
    if (!closedKeys(payload, ['text'])) throw input();
    return { text: assertTextField(payload.text, 4000) };
  }
  // decision
  if (!closedKeys(payload, ['questionEventId', 'answerEventId', 'text'])) throw input();
  if (!isUuid(payload.questionEventId)) throw input();
  if (payload.answerEventId !== undefined && !isUuid(payload.answerEventId)) throw input();
  const text = optionalTextField(payload.text, 4000);
  return {
    questionEventId: payload.questionEventId,
    ...(payload.answerEventId !== undefined ? { answerEventId: payload.answerEventId } : {}),
    ...(text !== undefined ? { text } : {}),
  };
}

function normalizeFrom(from) {
  if (!closedKeys(from, ['nodeId', 'participantId', 'actor'])) throw input();
  if (typeof from.participantId !== 'string' || !tokenPattern.test(from.participantId)) throw input();
  const nodeId = from.nodeId ?? null;
  const actor = from.actor ?? null;
  if (nodeId !== null && (typeof nodeId !== 'string' || !nodeIdPattern.test(nodeId))) throw input();
  if (actor !== null && (typeof actor !== 'string' || !tokenPattern.test(actor))) throw input();
  return { nodeId, participantId: from.participantId, actor };
}

function normalizeTo(to) {
  if (!isPlainObject(to) || !closedKeys(to, ['participantId', 'nodeId', 'broadcast'])) throw input();
  const present = ['participantId', 'nodeId', 'broadcast'].filter((key) => to[key] !== undefined);
  if (present.length !== 1) throw input('A2A to must name exactly one of participantId, nodeId, broadcast.');
  if (to.broadcast !== undefined) {
    if (to.broadcast !== true) throw input();
    return { broadcast: true };
  }
  if (to.participantId !== undefined) {
    if (typeof to.participantId !== 'string' || !tokenPattern.test(to.participantId)) throw input();
    return { participantId: to.participantId };
  }
  if (typeof to.nodeId !== 'string' || !nodeIdPattern.test(to.nodeId)) throw input();
  return { nodeId: to.nodeId };
}

// Pure wire validation: returns a normalized (redacted) envelope clone or
// throws a typed error (E_VERSION for integer versions > 1; E_INPUT for
// everything else malformed). Performs zero writes by construction.
export function validateEnvelope(envelope) {
  if (!isPlainObject(envelope)) throw input();
  if (Object.keys(envelope).some((key) => !ENVELOPE_KEYS.includes(key))) throw input();
  if (envelope.protocol !== A2A_PROTOCOL) throw input('Unknown A2A protocol.');
  if (Number.isInteger(envelope.version) && envelope.version > A2A_VERSION) {
    throw fail('E_VERSION', `Unsupported A2A protocol version ${envelope.version}; this implementation speaks version ${A2A_VERSION}.`);
  }
  if (envelope.version !== A2A_VERSION) throw input('Invalid A2A version.');
  if (!isUuid(envelope.id)) throw input('Invalid A2A message id.');
  if (!A2A_KINDS.includes(envelope.kind)) throw input('Unknown A2A message kind.');
  if (!isUuid(envelope.projectSessionId)) throw input('Invalid A2A projectSessionId.');
  if (envelope.runId !== undefined && !isUuid(envelope.runId)) throw input('Invalid A2A runId.');
  if (envelope.replyTo !== undefined && envelope.replyTo !== null && !isUuid(envelope.replyTo)) throw input();
  if (!isIsoStamp(envelope.sentAt)) throw input('Invalid A2A sentAt.');
  if (envelope.expiresAt !== undefined && envelope.expiresAt !== null && !isIsoStamp(envelope.expiresAt)) throw input();
  if ((envelope.kind === 'accept' || envelope.kind === 'reject') && !isUuid(envelope.replyTo)) {
    throw input('A2A accept/reject must bind to a delegate offer id via replyTo.');
  }
  const normalized = {
    protocol: A2A_PROTOCOL,
    version: A2A_VERSION,
    id: envelope.id,
    kind: envelope.kind,
    from: normalizeFrom(envelope.from),
    to: normalizeTo(envelope.to),
    ...(envelope.runId !== undefined ? { runId: envelope.runId } : {}),
    projectSessionId: envelope.projectSessionId,
    ...(envelope.replyTo !== undefined && envelope.replyTo !== null ? { replyTo: envelope.replyTo } : {}),
    payload: normalizePayload(envelope.kind, envelope.payload ?? {}),
    sentAt: envelope.sentAt,
    ...(envelope.expiresAt !== undefined && envelope.expiresAt !== null ? { expiresAt: envelope.expiresAt } : {}),
  };
  if (JSON.stringify(normalized).length > MAX_ENVELOPE_CHARS) throw input('A2A envelope exceeds the bounded size.');
  return normalized;
}

export function encodeEnvelope(envelope) {
  const normalized = validateEnvelope(envelope);
  return `silka-a2a:v${normalized.version}:${JSON.stringify(normalized)}`;
}

// Decode one journal view text. Returns null for non-A2A events (the journal
// is shared with plain sends/receipts/decisions). A silka-a2a text that is
// malformed, unknown-kind or future-version throws typed (fail closed: the
// consumer must upgrade rather than best-effort-parse).
export function decodeEnvelopeText(text) {
  if (typeof text !== 'string') return null;
  const match = A2A_TEXT_RE.exec(text);
  if (!match) return null;
  let parsed;
  try {
    parsed = JSON.parse(text.slice(match[0].length));
  } catch {
    throw input('Malformed A2A message in journal.');
  }
  return validateEnvelope(parsed);
}

export function decodeA2AView(view) {
  if (!view || typeof view !== 'object') return null;
  const envelope = decodeEnvelopeText(view.text);
  if (!envelope) return null;
  return {
    eventId: view.eventId, kind: envelope.kind, messageId: envelope.id,
    source: view.source ?? null, journalTo: view.to ?? null, journalReplyTo: view.replyTo ?? null,
    envelope,
  };
}

// Consumer-side dedupe for at-least-once delivery: first occurrence of each
// message id wins, order preserved. Accepts decoded messages
// ({messageId}|{envelope:{id}}), raw envelopes ({id}), or any mix. Items
// without an identifiable id are kept (they cannot be proven duplicates).
export function dedupeById(messages) {
  if (!Array.isArray(messages)) throw input();
  const seen = new Set();
  const out = [];
  for (const item of messages) {
    const id = item?.messageId ?? item?.envelope?.id ?? item?.id ?? null;
    if (id !== null && id !== undefined) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    out.push(item);
  }
  return out;
}

const ROLE_CAPABILITIES = Object.freeze({
  viewer: Object.freeze(['discover', 'read-inbox']),
  editor: Object.freeze(['discover', 'read-inbox', 'send', 'offer-delegate', 'answer-offer', 'ask-question']),
  coordinator: Object.freeze(['discover', 'read-inbox', 'send', 'offer-delegate', 'answer-offer',
    'ask-question', 'accept-decision', 'decide-question', 'failover-sync', 'set-budget']),
  owner: Object.freeze(['discover', 'read-inbox', 'send', 'offer-delegate', 'answer-offer',
    'ask-question', 'accept-decision', 'decide-question', 'failover-sync', 'set-budget',
    'grant-role', 'takeover-run']),
});

function pageViews(runs, runId, cursor, limit) {
  return runs.inbox({ runId, ...(cursor ? { after: cursor } : {}), limit });
}

// All raw journal views of a run (paging the existing inbox read).
function journalViews(runs, runId) {
  const views = [];
  let cursor;
  for (let page = 0; page < 1000; page += 1) {
    const result = pageViews(runs, runId, cursor, 100);
    if (!Array.isArray(result?.items)) throw fail('E_STATE', 'Run inbox is unavailable.');
    views.push(...result.items);
    if (!result.hasMore) return views;
    cursor = result.nextCursor;
    if (page === 999) throw fail('E_STATE', 'Run inbox is too large.');
  }
  return views;
}

function messageKeyOf(message) {
  return message?.messageId ?? message?.envelope?.id ?? null;
}

function isAddressedTo(envelope, { participantId, nodeId }) {
  if (envelope.to.broadcast === true) return true;
  if (envelope.to.participantId !== undefined) return envelope.to.participantId === participantId;
  if (envelope.to.nodeId !== undefined) return nodeId !== null && envelope.to.nodeId === nodeId;
  return false;
}

// Receive-side view over the shared journal: messages addressed to this
// participant/node (or broadcast), in journal order. The cursor returned is
// caller state — poll() stores nothing server-side; re-polling an old cursor
// replays (at-least-once), and dedupeById() collapses replays.
export class A2AMailbox {
  constructor(runs, { runId, participantId, nodeId = null } = {}) {
    if (!runs || typeof runs.inbox !== 'function') throw input();
    if (!isUuid(runId)) throw input();
    if (typeof participantId !== 'string' || !tokenPattern.test(participantId)) throw input();
    if (nodeId !== null && (typeof nodeId !== 'string' || !nodeIdPattern.test(nodeId))) throw input();
    this.runs = runs;
    this.runId = runId;
    this.participantId = participantId;
    this.nodeId = nodeId;
  }

  poll({ cursor, limit = 100 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw input();
    const messages = [];
    let after = cursor;
    let nextCursor = cursor ?? null;
    let hasMore = false;
    for (let page = 0; page < 1000; page += 1) {
      const result = pageViews(this.runs, this.runId, after, Math.min(limit, 100));
      if (!Array.isArray(result?.items)) throw fail('E_STATE', 'Run inbox is unavailable.');
      // A malformed/future A2A text fails the poll closed (typed) instead of
      // being silently skipped — the caller must upgrade consumers.
      for (const view of result.items) {
        const decoded = decodeA2AView(view);
        if (decoded && isAddressedTo(decoded.envelope, this)) messages.push(decoded);
      }
      nextCursor = result.nextCursor;
      hasMore = Boolean(result.hasMore);
      if (messages.length >= limit) break;
      if (!result.hasMore) break;
      after = result.nextCursor;
    }
    return { messages: messages.slice(0, limit), nextCursor, hasMore };
  }
}

export function createA2AChannel({ runs, participantId, actor = null, nodeId = null, now, delegate } = {}) {
  if (!runs || typeof runs.send !== 'function' || typeof runs.inbox !== 'function') throw input();
  if (typeof participantId !== 'string' || !tokenPattern.test(participantId)) throw input();
  if (actor !== null && (typeof actor !== 'string' || !tokenPattern.test(actor))) throw input();
  if (nodeId !== null && (typeof nodeId !== 'string' || !nodeIdPattern.test(nodeId))) throw input();
  if (now !== undefined && typeof now !== 'function') throw input();
  if (delegate !== undefined && typeof delegate !== 'function') throw input();
  const nowIso = () => (now ? String(now()) : new Date().toISOString());
  const nowMs = () => {
    const raw = now ? now() : new Date().toISOString();
    const parsed = raw instanceof Date ? raw.getTime() : typeof raw === 'number' ? raw : Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : Date.now();
  };
  const identity = { nodeId, participantId, actor };

  // Every decoded A2A message in one run journal (unfiltered), for offer /
  // answer lookups. Read-only.
  function scan(runId) {
    if (!isUuid(runId)) throw input();
    return journalViews(runs, runId).map(decodeA2AView).filter(Boolean);
  }

  function findInJournal(runId, messageId) {
    return scan(runId).find((m) => messageKeyOf(m) === messageId) ?? null;
  }

  function journalEventIdFor(runId, envelopeId) {
    const found = findInJournal(runId, envelopeId);
    return found ? found.eventId : undefined;
  }

  function eventExistsInRun(runId, eventId) {
    return journalViews(runs, runId).some((view) => view.eventId === eventId);
  }

  // Send one envelope over the journal. Missing id/sentAt/from are filled
  // from this channel's identity; a caller-supplied version/kind/protocol is
  // validated as-is (refusals throw before any write — zero writes).
  // opts.operation overrides the store operation-id (negotiation answers);
  // opts.journalReplyTo pins the journal reply linkage.
  function send(inputEnvelope, opts = {}) {
    if (!isPlainObject(inputEnvelope)) throw input();
    if (Object.keys(inputEnvelope).some((key) => !ENVELOPE_KEYS.includes(key))) throw input();
    if (!isUuid(inputEnvelope.runId)) throw input('A2A send requires runId: the run journal is the transport.');
    const draft = {
      protocol: inputEnvelope.protocol ?? A2A_PROTOCOL,
      version: inputEnvelope.version ?? A2A_VERSION,
      id: inputEnvelope.id ?? randomUUID(),
      kind: inputEnvelope.kind,
      from: inputEnvelope.from ?? { ...identity },
      to: inputEnvelope.to,
      runId: inputEnvelope.runId,
      projectSessionId: inputEnvelope.projectSessionId,
      ...(inputEnvelope.replyTo !== undefined ? { replyTo: inputEnvelope.replyTo } : {}),
      payload: inputEnvelope.payload ?? {},
      sentAt: inputEnvelope.sentAt ?? nowIso(),
      ...(inputEnvelope.expiresAt !== undefined ? { expiresAt: inputEnvelope.expiresAt } : {}),
    };
    const envelope = validateEnvelope(draft);
    const runId = envelope.runId;
    // The envelope's project claim must match the run's actual project
    // (budgetState is a read-only derivation that names the project).
    if (typeof runs.budgetState === 'function') {
      const state = runs.budgetState({ runId });
      if (state?.projectSessionId && state.projectSessionId !== envelope.projectSessionId) throw input();
    }
    // Transport-level idempotency: same message id already in the journal ->
    // replay result, no second write. (The store once() claim with
    // operation-id = message id is the atomic backstop under concurrency.)
    const existing = findInJournal(runId, envelope.id);
    if (existing) {
      return { messageId: envelope.id, eventId: existing.eventId, envelope, replayed: true };
    }
    let journalReplyTo = opts.journalReplyTo;
    if (journalReplyTo === undefined) {
      if (envelope.kind === 'decision') {
        journalReplyTo = envelope.payload.questionEventId;
      } else if (envelope.kind === 'result' && eventExistsInRun(runId, envelope.payload.receiptEventId)) {
        journalReplyTo = envelope.payload.receiptEventId;
      } else if (envelope.replyTo) {
        journalReplyTo = journalEventIdFor(runId, envelope.replyTo);
      }
    }
    const journalTo = envelope.kind === 'question'
      ? 'dot'
      : envelope.to.participantId ?? envelope.to.nodeId ?? 'broadcast';
    const text = encodeEnvelope(envelope);
    if (text.length > MAX_TEXT_CHARS) throw input('A2A envelope exceeds the journal text bound.');
    const operation = opts.operation ?? envelope.id;
    const stored = runs.send({
      runId, text, to: journalTo,
      ...(journalReplyTo ? { replyTo: journalReplyTo } : {}),
      participantId,
    }, operation);
    return { messageId: envelope.id, eventId: stored.eventId, envelope, replayed: false };
  }

  function inbox({ runId, cursor, limit } = {}) {
    return new A2AMailbox(runs, { runId, participantId, nodeId }).poll({ cursor, limit });
  }

  // Presence-backed discovery (read-only): live participants of a project
  // (optionally run-scoped) with freshness and derived capabilities.
  // Expired presence is already pruned by listPresence().
  function discover({ projectSessionId, runId } = {}) {
    if (!isUuid(projectSessionId)) throw input();
    if (runId !== undefined && !isUuid(runId)) throw input();
    if (typeof runs.listPresence !== 'function') throw fail('E_POLICY', 'Presence reads are not available on this store.');
    const listed = runs.listPresence({ projectSessionId, ...(runId ? { runId } : {}) });
    if (listed?.state !== 'found') {
      return { state: 'unavailable', projectSessionId, runId: runId ?? null, participants: [] };
    }
    let grants = [];
    if (runId && typeof runs.listGrants === 'function') {
      try {
        grants = runs.listGrants({ runId }).grants ?? [];
      } catch (err) {
        if (!['E_NOT_FOUND', 'E_SCOPE'].includes(err?.code)) throw err;
        grants = [];
      }
    }
    const grantByParticipant = new Map(grants.map((g) => [g.participantId, g.role]));
    const atMs = nowMs();
    const participants = (listed.participants ?? []).map((row) => {
      const effective = row.effectiveParticipantId;
      const grantRole = grantByParticipant.get(effective) ?? null;
      let capabilities; let capabilitySource; let role;
      const declared = Array.isArray(row.meta?.capabilities)
        ? row.meta.capabilities.filter((cap) => typeof cap === 'string' && capabilityPattern.test(cap)).slice(0, 16)
        : null;
      if (declared) {
        capabilities = declared; capabilitySource = 'presence-meta'; role = grantRole ?? row.role ?? null;
      } else if (grantRole) {
        role = grantRole; capabilities = [...ROLE_CAPABILITIES[grantRole]]; capabilitySource = 'grants';
      } else if (runId) {
        // No grants on this run: legacy mode (roleOf) — every project-
        // authorized participant keeps full pre-grant rights.
        role = 'owner'; capabilities = [...ROLE_CAPABILITIES.owner]; capabilitySource = 'legacy-owner';
      } else if (row.role && RUN_ROLES.includes(row.role)) {
        role = row.role; capabilities = [...ROLE_CAPABILITIES[row.role]]; capabilitySource = 'presence-role';
      } else {
        role = null; capabilities = [...ROLE_CAPABILITIES.viewer]; capabilitySource = 'baseline';
      }
      const seenMs = Date.parse(row.lastSeenAt ?? '');
      const ageMs = Number.isFinite(seenMs) && Number.isFinite(atMs) ? Math.max(0, atMs - seenMs) : null;
      return {
        participantId: effective,
        claimedParticipantId: row.participantId ?? null,
        actor: row.actor ?? null,
        selfAsserted: Boolean(row.selfAsserted),
        nodeId: row.nodeId ?? null,
        role,
        capabilities,
        capabilitySource,
        lastSeenAt: row.lastSeenAt ?? null,
        ageMs,
        fresh: ageMs !== null && ageMs <= PRESENCE_TTL_MS,
      };
    });
    return { state: 'found', projectSessionId, runId: runId ?? null, participants };
  }

  function answersFor(messages, offerId) {
    return messages.filter((m) => (m.kind === 'accept' || m.kind === 'reject')
      && m.envelope.replyTo === offerId);
  }

  function findOffer(runId, offerId) {
    const messages = scan(runId);
    const offer = messages.find((m) => m.kind === 'delegate' && messageKeyOf(m) === offerId) ?? null;
    return { messages, offer };
  }

  function assertOfferee(offer) {
    if (!isAddressedTo(offer.envelope, { participantId, nodeId })) {
      throw fail('E_FORBIDDEN', 'This channel is not the offeree of the delegate offer.');
    }
  }

  // Mirrors registerFollowup's id derivation in persistent-runs
  // (hash([projectSessionId, {idempotencyKey}]) — the same derivation
  // mission-supervisor.mjs exports as expectedFollowupId): lets a replayed
  // accept name the exact reservation/session without dispatching again.
  const expectedFollowupId = (projectSessionIdValue, idempotencyKey) =>
    createHash('sha256').update(JSON.stringify([projectSessionIdValue, { idempotencyKey }])).digest('hex');

  function followupForKey(runId, projectSessionIdValue, idempotencyKey) {
    const followupId = expectedFollowupId(projectSessionIdValue, idempotencyKey);
    if (typeof runs.followups !== 'function') return { followupId, sessionId: null };
    try {
      const listing = runs.followups();
      const row = (listing?.targets ?? []).find((r) => r.runId === runId && r.id === followupId) ?? null;
      return { followupId, sessionId: row?.sessionId ?? null };
    } catch {
      return { followupId, sessionId: null };
    }
  }

  // Accept a delegate offer and execute it through the existing delegation
  // path. One-time claim keyed by offer id (mirror acceptDecision): a prior
  // accept replays its recorded result without dispatching again; a prior
  // reject conflicts. Expired offers refuse E_EXPIRED with zero dispatch.
  // The answer send additionally pins operation-id `a2a-answer-<offerId>` so
  // the store-level once() claim itself refuses a conflicting same-actor
  // answer atomically; the journal scan covers cross-actor/cross-node
  // replays after sync.
  async function acceptOffer({ runId, offerId, note } = {}) {
    if (typeof delegate !== 'function') throw fail('E_POLICY', 'A2A accept requires an injected delegate (the existing delegation path).');
    if (!isUuid(offerId)) throw input();
    const targetRunId = runId ?? null;
    // runId is required to locate the offer journal; callers that only hold
    // the offer id pass the run explicitly (the journal is per-run).
    if (!isUuid(targetRunId)) throw input('acceptOffer requires runId.');
    const { messages, offer } = findOffer(targetRunId, offerId);
    if (!offer) throw fail('E_NOT_FOUND', 'Delegate offer not available.');
    assertOfferee(offer);
    const prior = answersFor(messages, offerId);
    const priorAccept = prior.find((m) => m.kind === 'accept');
    const priorReject = prior.find((m) => m.kind === 'reject');
    const idempotencyKey = offer.envelope.payload.idempotencyKey ?? `a2a:${offerId}`;
    if (priorAccept) {
      const existing = followupForKey(targetRunId, offer.envelope.projectSessionId, idempotencyKey);
      return {
        offerId, messageId: priorAccept.messageId, eventId: priorAccept.eventId,
        followupId: existing.followupId, sessionId: existing.sessionId,
        alreadyAccepted: true, offer: offer.envelope,
      };
    }
    if (priorReject) throw fail('E_CONFLICT', 'This delegate offer was already rejected.');
    const expiresAt = offer.envelope.expiresAt;
    if (expiresAt && nowMs() > Date.parse(expiresAt)) {
      throw fail('E_EXPIRED', 'This delegate offer has expired; no work was dispatched.');
    }
    if (typeof runs.budgetState === 'function') {
      const budget = runs.budgetState({ runId: targetRunId });
      if (budget?.exhausted) throw fail('E_BUDGET_EXHAUSTED', 'The run budget is exhausted; the offer was not dispatched.');
    }
    const sent = send({
      kind: 'accept',
      from: { ...identity },
      to: offer.envelope.from.participantId
        ? { participantId: offer.envelope.from.participantId }
        : { broadcast: true },
      runId: targetRunId,
      projectSessionId: offer.envelope.projectSessionId,
      replyTo: offerId,
      payload: note !== undefined ? { note } : {},
      sentAt: nowIso(),
    }, { operation: `a2a-answer-${offerId}`, journalReplyTo: offer.eventId });
    let reservation = null;
    const beforeLaunch = () => {
      reservation = runs.reserveDelegation(targetRunId, offer.envelope.projectSessionId, idempotencyKey);
      return reservation;
    };
    const fields = {
      role: offer.envelope.payload.role,
      access: offer.envelope.payload.access,
      task: offer.envelope.payload.task,
      acceptance: offer.envelope.payload.acceptance,
      idempotencyKey,
      ...(offer.envelope.payload.workspace ? { workspace: offer.envelope.payload.workspace } : {}),
    };
    const launched = await delegate(fields, beforeLaunch);
    return {
      offerId, messageId: sent.messageId, eventId: sent.eventId,
      followupId: launched?.followupId ?? reservation?.followupId ?? null,
      sessionId: launched?.sessionId ?? null,
      alreadyAccepted: false,
      reused: Boolean(launched?.reused),
      offer: offer.envelope,
    };
  }

  // Reject a delegate offer: recorded, closes the offer, launches nothing.
  // Replay returns the recorded rejection; rejecting an accepted offer
  // conflicts.
  function rejectOffer({ runId, offerId, reason } = {}) {
    if (!isUuid(offerId)) throw input();
    if (!isUuid(runId)) throw input('rejectOffer requires runId.');
    const { messages, offer } = findOffer(runId, offerId);
    if (!offer) throw fail('E_NOT_FOUND', 'Delegate offer not available.');
    assertOfferee(offer);
    const prior = answersFor(messages, offerId);
    const priorReject = prior.find((m) => m.kind === 'reject');
    if (priorReject) {
      return { offerId, messageId: priorReject.messageId, eventId: priorReject.eventId, alreadyRejected: true };
    }
    if (prior.some((m) => m.kind === 'accept')) {
      throw fail('E_CONFLICT', 'This delegate offer was already accepted.');
    }
    const sent = send({
      kind: 'reject',
      from: { ...identity },
      to: offer.envelope.from.participantId
        ? { participantId: offer.envelope.from.participantId }
        : { broadcast: true },
      runId,
      projectSessionId: offer.envelope.projectSessionId,
      replyTo: offerId,
      payload: reason !== undefined ? { reason } : {},
      sentAt: nowIso(),
    }, { operation: `a2a-answer-${offerId}`, journalReplyTo: offer.eventId });
    return { offerId, messageId: sent.messageId, eventId: sent.eventId, alreadyRejected: false };
  }

  // Resolve a result message's evidence through the existing evidence() —
  // the protocol itself never carries artifact bodies.
  function evidenceForResult(envelopeOrMessage) {
    const envelope = envelopeOrMessage?.envelope ?? envelopeOrMessage;
    if (!envelope || envelope.kind !== 'result') throw input('evidenceForResult requires a result message.');
    const receiptEventId = envelope.payload?.receiptEventId;
    if (!isUuid(receiptEventId)) throw input();
    if (typeof runs.evidence !== 'function') throw fail('E_POLICY', 'Evidence reads are not available on this store.');
    return { receiptEventId, evidence: runs.evidence({ eventId: receiptEventId }) };
  }

  return {
    participantId, nodeId, actor,
    send, inbox, discover, acceptOffer, rejectOffer, scan, evidenceForResult,
    mailbox: (runId) => new A2AMailbox(runs, { runId, participantId, nodeId }),
  };
}

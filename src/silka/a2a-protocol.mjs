import { createHash, randomUUID } from 'node:crypto';
import { PRESENCE_TTL_MS, RUN_ROLES } from './persistent-runs.mjs';
import { redactSecrets } from './redact.mjs';

/**
 * @typedef {Error & { code: string, [key: string]: unknown }} A2AError
 * @typedef {'discover'|'delegate'|'accept'|'reject'|'result'|'question'|'decision'} A2AKind
 * @typedef {{ nodeId: string | null, participantId: string, actor: string | null }} NormalizedFrom
 * @typedef {{ participantId?: string, nodeId?: string, broadcast?: boolean }} NormalizedTo
 * @typedef {{ maxTurns?: number, maxWallMs?: number }} A2ABudget
 * @typedef {{ capabilities?: string[], query?: string, task?: string, acceptance?: string, role?: string, access?: string, workspace?: string, idempotencyKey?: string, budget?: A2ABudget, note?: string, reason?: string, receiptEventId?: string, status?: string, summary?: string, text?: string, questionEventId?: string, answerEventId?: string, [key: string]: unknown }} A2APayload
 * @typedef {{ task: string, acceptance: string, role: string, access: string, workspace?: string, idempotencyKey?: string, budget?: A2ABudget }} DelegatePayload
 * @typedef {{ questionEventId: string, answerEventId?: string, text?: string }} DecisionPayload
 * @typedef {{ receiptEventId: string, status?: string, summary?: string }} ResultPayload
 * @typedef {{ protocol: string, version: number, id: string, kind: A2AKind, from: NormalizedFrom, to: NormalizedTo, runId?: string, projectSessionId: string, replyTo?: string, payload: A2APayload, sentAt: string, expiresAt?: string }} NormalizedEnvelope
 * @typedef {{ protocol?: unknown, version?: unknown, id?: unknown, kind?: unknown, from?: unknown, to?: unknown, runId?: unknown, projectSessionId?: unknown, replyTo?: unknown, payload?: unknown, sentAt?: unknown, expiresAt?: unknown, [key: string]: unknown }} A2AEnvelopeInput
 * @typedef {{ eventId: string, kind: A2AKind, messageId: string, source: string | null, journalTo: string | null, journalReplyTo: string | null, envelope: NormalizedEnvelope }} DecodedMessage
 * @typedef {{ eventId: string, source?: string, kind?: string, text?: string, to?: string, replyTo?: string | null, [key: string]: unknown }} InboxView
 * @typedef {{ items: InboxView[], nextCursor: string, hasMore: boolean, [key: string]: unknown }} InboxResult
 * @typedef {{ participantId: string, effectiveParticipantId: string, actor?: string | null, selfAsserted?: boolean, nodeId?: string | null, role?: string | null, lastSeenAt?: string, meta?: { [key: string]: unknown } | null, [key: string]: unknown }} PresenceLoose
 * @typedef {{ participantId: string, role: string, [key: string]: unknown }} GrantLoose
 * @typedef {{ id: string, runId: string, sessionId?: string | null, [key: string]: unknown }} FollowupLoose
 * @typedef {{ inbox: (args: { runId: string, after?: string, limit?: number }) => InboxResult, send: (args: { runId: string, text: string, to: string, replyTo?: string, participantId: string }, operation: string) => { eventId: string, [key: string]: unknown }, budgetState?: (args: { runId: string }) => { projectSessionId?: string | null, exhausted?: boolean, [key: string]: unknown } | null | undefined, listPresence?: (args: { projectSessionId: string, runId?: string }) => { state?: string, participants?: PresenceLoose[], [key: string]: unknown } | null | undefined, listGrants?: (args: { runId: string }) => { grants?: GrantLoose[], [key: string]: unknown }, followups?: () => { targets?: FollowupLoose[], [key: string]: unknown }, reserveDelegation: (runId: string, projectSessionId: string, idempotencyKey: string) => { followupId: string, [key: string]: unknown }, evidence?: (args: { eventId: string }) => unknown, [key: string]: unknown }} A2ARuns
 * @typedef {{ messages: DecodedMessage[], nextCursor: string | null, hasMore: boolean }} PollResult
 * @typedef {{ role: string, access: string, task: string, acceptance: string, idempotencyKey: string, workspace?: string }} DelegateFields
 * @typedef {{ followupId?: string, sessionId?: string | null, reused?: boolean, [key: string]: unknown }} DelegateLaunchResult
 * @typedef {(fields: DelegateFields, beforeLaunch: () => { followupId: string }) => Promise<DelegateLaunchResult | null | undefined> | DelegateLaunchResult | null | undefined} DelegateFn
 * @typedef {{ runs: A2ARuns, participantId: string, actor?: string | null, nodeId?: string | null, now?: () => unknown, delegate?: DelegateFn }} CreateChannelOpts
 * @typedef {{ messageId: string, eventId: string, envelope: NormalizedEnvelope, replayed: boolean }} SendResult
 * @typedef {{ operation?: string, journalReplyTo?: string }} SendOpts
 * @typedef {{ participantId: string, claimedParticipantId: string | null, actor: string | null, selfAsserted: boolean, nodeId: string | null, role: string | null, capabilities: string[], capabilitySource: string, lastSeenAt: string | null, ageMs: number | null, fresh: boolean }} DiscoveredParticipant
 * @typedef {{ state: string, projectSessionId: string, runId: string | null, participants: DiscoveredParticipant[] }} DiscoverResult
 * @typedef {{ offerId: string, messageId: string, eventId: string, followupId: string | null, sessionId: string | null, alreadyAccepted: boolean, reused?: boolean, offer: NormalizedEnvelope }} AcceptOfferResult
 * @typedef {{ offerId: string, messageId: string, eventId: string, alreadyRejected: boolean }} RejectOfferResult
 * @typedef {{ participantId: string, nodeId: string | null, actor: string | null, send: (inputEnvelope: A2AEnvelopeInput, opts?: SendOpts) => SendResult, inbox: (args?: { runId?: string, cursor?: string, limit?: number }) => PollResult, discover: (args?: { projectSessionId?: string, runId?: string }) => DiscoverResult, acceptOffer: (args?: { runId?: string, offerId?: string, note?: string }) => Promise<AcceptOfferResult>, rejectOffer: (args?: { runId?: string, offerId?: string, reason?: string }) => RejectOfferResult, scan: (runId: string) => DecodedMessage[], evidenceForResult: (envelopeOrMessage: unknown) => { receiptEventId: string, evidence: unknown }, mailbox: (runId: string) => A2AMailbox }} A2AChannel
 */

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

/** @type {(code: string, message: string, extra?: Record<string, unknown>) => A2AError} */
const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code }, extra);
/** @type {(message?: string) => A2AError} */
const input = (message = 'Invalid A2A message.') => fail('E_INPUT', message);
/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/** @param {unknown} value @returns {value is string} */
const isUuid = (value) => typeof value === 'string' && uuidPattern.test(value);
/** @param {unknown} value @returns {value is string} */
const isIsoStamp = (value) => typeof value === 'string' && value.length >= 1 && value.length <= 64
  && Number.isFinite(Date.parse(value));
/**
 * @param {unknown} obj
 * @param {string[]} allow
 * @returns {boolean}
 */
const closedKeys = (obj, allow) => isPlainObject(obj)
  && Object.keys(obj).every((key) => allow.includes(key));

/**
 * @param {unknown} value
 * @param {number} max
 * @returns {string}
 */
function assertTextField(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw input();
  return redactSecrets(value.trim());
}
/**
 * @param {unknown} value
 * @param {number} max
 * @returns {string | undefined}
 */
function optionalTextField(value, max) {
  if (value === undefined) return undefined;
  return assertTextField(value, max);
}

// Per-kind payload schemas (closed objects; free text redacted with
// redactSecrets BEFORE encoding — the send() convention — so secrets never
// reach the journal and the encoded JSON stays valid). Anything outside the
// closed set, including artifact bodies on any kind, is E_INPUT.
/**
 * @param {unknown} kind
 * @param {unknown} payload
 * @returns {A2APayload}
 */
function normalizePayload(kind, payload) {
  if (!isPlainObject(payload)) throw input('A2A payload must be an object.');
  if (kind === 'discover') {
    if (!closedKeys(payload, ['capabilities', 'query'])) throw input();
    /** @type {A2APayload} */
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
    if (!['plan', 'implement', 'review'].includes(/** @type {string} */ (role))
        || !['read-only', 'workspace-write'].includes(/** @type {string} */ (access))
        || (role === 'review' && access !== 'read-only')) throw input();
    if (payload.workspace !== undefined
        && (typeof payload.workspace !== 'string' || !aliasPattern.test(payload.workspace))) throw input();
    if (payload.idempotencyKey !== undefined
        && (typeof payload.idempotencyKey !== 'string' || !idempotencyKeyPattern.test(payload.idempotencyKey))) throw input();
    /** @type {A2ABudget | undefined} */
    let budget;
    if (payload.budget !== undefined) {
      if (!closedKeys(payload.budget, ['maxTurns', 'maxWallMs'])) throw input();
      const budgetInput = /** @type {{ maxTurns?: unknown, maxWallMs?: unknown, [key: string]: unknown }} */ (payload.budget);
      /** @type {{ [key: string]: number }} */
      const budgetOut = {};
      for (const key of ['maxTurns', 'maxWallMs']) {
        const budgetValue = budgetInput[key];
        if (budgetValue !== undefined) {
          if (!Number.isSafeInteger(budgetValue) || /** @type {number} */ (budgetValue) < 1) throw input();
          budgetOut[key] = /** @type {number} */ (budgetValue);
        }
      }
      budget = budgetOut;
    }
    return {
      task, acceptance, role: /** @type {string} */ (role), access: /** @type {string} */ (access),
      ...(payload.workspace !== undefined ? { workspace: /** @type {string} */ (payload.workspace) } : {}),
      ...(payload.idempotencyKey !== undefined ? { idempotencyKey: /** @type {string} */ (payload.idempotencyKey) } : {}),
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
    if (payload.status !== undefined && !['completed', 'failed', 'cancelled'].includes(/** @type {string} */ (payload.status))) throw input();
    const summary = optionalTextField(payload.summary, 512);
    return {
      receiptEventId: /** @type {string} */ (payload.receiptEventId),
      ...(payload.status !== undefined ? { status: /** @type {string} */ (payload.status) } : {}),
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
    questionEventId: /** @type {string} */ (payload.questionEventId),
    ...(payload.answerEventId !== undefined ? { answerEventId: /** @type {string} */ (payload.answerEventId) } : {}),
    ...(text !== undefined ? { text } : {}),
  };
}

/**
 * @param {unknown} from
 * @returns {NormalizedFrom}
 */
function normalizeFrom(from) {
  if (!closedKeys(from, ['nodeId', 'participantId', 'actor'])) throw input();
  const fromObj = /** @type {{ nodeId?: unknown, participantId?: unknown, actor?: unknown }} */ (from);
  if (typeof fromObj.participantId !== 'string' || !tokenPattern.test(fromObj.participantId)) throw input();
  const nodeId = fromObj.nodeId ?? null;
  const actor = fromObj.actor ?? null;
  if (nodeId !== null && (typeof nodeId !== 'string' || !nodeIdPattern.test(nodeId))) throw input();
  if (actor !== null && (typeof actor !== 'string' || !tokenPattern.test(actor))) throw input();
  return { nodeId: /** @type {string | null} */ (nodeId), participantId: fromObj.participantId, actor: /** @type {string | null} */ (actor) };
}

/**
 * @param {unknown} to
 * @returns {NormalizedTo}
 */
function normalizeTo(to) {
  if (!isPlainObject(to) || !closedKeys(to, ['participantId', 'nodeId', 'broadcast'])) throw input();
  const toObj = /** @type {{ participantId?: unknown, nodeId?: unknown, broadcast?: unknown, [key: string]: unknown }} */ (to);
  const present = ['participantId', 'nodeId', 'broadcast'].filter((key) => toObj[key] !== undefined);
  if (present.length !== 1) throw input('A2A to must name exactly one of participantId, nodeId, broadcast.');
  if (toObj.broadcast !== undefined) {
    if (toObj.broadcast !== true) throw input();
    return { broadcast: true };
  }
  if (toObj.participantId !== undefined) {
    if (typeof toObj.participantId !== 'string' || !tokenPattern.test(toObj.participantId)) throw input();
    return { participantId: toObj.participantId };
  }
  if (typeof toObj.nodeId !== 'string' || !nodeIdPattern.test(toObj.nodeId)) throw input();
  return { nodeId: toObj.nodeId };
}

// Pure wire validation: returns a normalized (redacted) envelope clone or
// throws a typed error (E_VERSION for integer versions > 1; E_INPUT for
// everything else malformed). Performs zero writes by construction.
/**
 * @param {unknown} envelope
 * @returns {NormalizedEnvelope}
 */
export function validateEnvelope(envelope) {
  if (!isPlainObject(envelope)) throw input();
  if (Object.keys(envelope).some((key) => !ENVELOPE_KEYS.includes(key))) throw input();
  if (envelope.protocol !== A2A_PROTOCOL) throw input('Unknown A2A protocol.');
  if (Number.isInteger(envelope.version) && /** @type {number} */ (envelope.version) > A2A_VERSION) {
    throw fail('E_VERSION', `Unsupported A2A protocol version ${envelope.version}; this implementation speaks version ${A2A_VERSION}.`);
  }
  if (envelope.version !== A2A_VERSION) throw input('Invalid A2A version.');
  if (!isUuid(envelope.id)) throw input('Invalid A2A message id.');
  if (!A2A_KINDS.includes(/** @type {A2AKind} */ (envelope.kind))) throw input('Unknown A2A message kind.');
  if (!isUuid(envelope.projectSessionId)) throw input('Invalid A2A projectSessionId.');
  if (envelope.runId !== undefined && !isUuid(envelope.runId)) throw input('Invalid A2A runId.');
  if (envelope.replyTo !== undefined && envelope.replyTo !== null && !isUuid(envelope.replyTo)) throw input();
  if (!isIsoStamp(envelope.sentAt)) throw input('Invalid A2A sentAt.');
  if (envelope.expiresAt !== undefined && envelope.expiresAt !== null && !isIsoStamp(envelope.expiresAt)) throw input();
  if ((envelope.kind === 'accept' || envelope.kind === 'reject') && !isUuid(envelope.replyTo)) {
    throw input('A2A accept/reject must bind to a delegate offer id via replyTo.');
  }
  /** @type {NormalizedEnvelope} */
  const normalized = {
    protocol: A2A_PROTOCOL,
    version: A2A_VERSION,
    id: /** @type {string} */ (envelope.id),
    kind: /** @type {A2AKind} */ (envelope.kind),
    from: normalizeFrom(envelope.from),
    to: normalizeTo(envelope.to),
    ...(envelope.runId !== undefined ? { runId: /** @type {string} */ (envelope.runId) } : {}),
    projectSessionId: /** @type {string} */ (envelope.projectSessionId),
    ...(envelope.replyTo !== undefined && envelope.replyTo !== null ? { replyTo: /** @type {string} */ (envelope.replyTo) } : {}),
    payload: normalizePayload(envelope.kind, envelope.payload ?? {}),
    sentAt: /** @type {string} */ (envelope.sentAt),
    ...(envelope.expiresAt !== undefined && envelope.expiresAt !== null ? { expiresAt: /** @type {string} */ (envelope.expiresAt) } : {}),
  };
  if (JSON.stringify(normalized).length > MAX_ENVELOPE_CHARS) throw input('A2A envelope exceeds the bounded size.');
  return normalized;
}

/**
 * @param {unknown} envelope
 * @returns {string}
 */
export function encodeEnvelope(envelope) {
  const normalized = validateEnvelope(envelope);
  return `silka-a2a:v${normalized.version}:${JSON.stringify(normalized)}`;
}

// Decode one journal view text. Returns null for non-A2A events (the journal
// is shared with plain sends/receipts/decisions). A silka-a2a text that is
// malformed, unknown-kind or future-version throws typed (fail closed: the
// consumer must upgrade rather than best-effort-parse).
/**
 * @param {unknown} text
 * @returns {NormalizedEnvelope | null}
 */
export function decodeEnvelopeText(text) {
  if (typeof text !== 'string') return null;
  const match = A2A_TEXT_RE.exec(text);
  if (!match) return null;
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(text.slice(/** @type {string} */ (match[0]).length));
  } catch {
    throw input('Malformed A2A message in journal.');
  }
  return validateEnvelope(parsed);
}

/**
 * @param {unknown} view
 * @returns {DecodedMessage | null}
 */
export function decodeA2AView(view) {
  if (!view || typeof view !== 'object') return null;
  const viewObj = /** @type {{ eventId?: unknown, source?: unknown, text?: unknown, to?: unknown, replyTo?: unknown, [key: string]: unknown }} */ (view);
  const envelope = decodeEnvelopeText(viewObj.text);
  if (!envelope) return null;
  return {
    eventId: /** @type {string} */ (viewObj.eventId), kind: envelope.kind, messageId: envelope.id,
    source: /** @type {string | null} */ (viewObj.source ?? null), journalTo: /** @type {string | null} */ (viewObj.to ?? null), journalReplyTo: /** @type {string | null} */ (viewObj.replyTo ?? null),
    envelope,
  };
}

// Consumer-side dedupe for at-least-once delivery: first occurrence of each
// message id wins, order preserved. Accepts decoded messages
// ({messageId}|{envelope:{id}}), raw envelopes ({id}), or any mix. Items
// without an identifiable id are kept (they cannot be proven duplicates).
/**
 * @param {Array<DecodedMessage | NormalizedEnvelope | Record<string, unknown>>} messages
 * @returns {Array<DecodedMessage | NormalizedEnvelope | Record<string, unknown>>}
 */
export function dedupeById(messages) {
  if (!Array.isArray(messages)) throw input();
  /** @type {Set<unknown>} */
  const seen = new Set();
  /** @type {Array<DecodedMessage | NormalizedEnvelope | Record<string, unknown>>} */
  const out = [];
  for (const item of messages) {
    const itemObj = /** @type {{ messageId?: unknown, envelope?: { id?: unknown } | null, id?: unknown }} */ (item);
    const id = itemObj?.messageId ?? itemObj?.envelope?.id ?? itemObj?.id ?? null;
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

/**
 * @param {A2ARuns} runs
 * @param {string} runId
 * @param {string | undefined} cursor
 * @param {number} limit
 * @returns {InboxResult}
 */
function pageViews(runs, runId, cursor, limit) {
  return runs.inbox({ runId, ...(cursor ? { after: cursor } : {}), limit });
}

// All raw journal views of a run (paging the existing inbox read).
/**
 * @param {A2ARuns} runs
 * @param {string} runId
 * @returns {InboxView[]}
 */
function journalViews(runs, runId) {
  /** @type {InboxView[]} */
  const views = [];
  /** @type {string | undefined} */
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

/**
 * @param {DecodedMessage} message
 * @returns {string | null}
 */
function messageKeyOf(message) {
  return message?.messageId ?? message?.envelope?.id ?? null;
}

/**
 * @param {NormalizedEnvelope} envelope
 * @param {{ participantId: string, nodeId: string | null }} addressee
 * @returns {boolean}
 */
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
  /**
   * @param {A2ARuns} runs
   * @param {{ runId?: string, participantId?: string, nodeId?: string | null }} [opts]
   */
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

  /**
   * @param {{ cursor?: string, limit?: number }} [opts]
   * @returns {PollResult}
   */
  poll({ cursor, limit = 100 } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw input();
    /** @type {DecodedMessage[]} */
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

/**
 * @param {CreateChannelOpts} [opts]
 * @returns {A2AChannel}
 */
export function createA2AChannel({ runs, participantId, actor = null, nodeId = null, now, delegate } = /** @type {CreateChannelOpts} */ ({})) {
  if (!runs || typeof runs.send !== 'function' || typeof runs.inbox !== 'function') throw input();
  if (typeof participantId !== 'string' || !tokenPattern.test(participantId)) throw input();
  if (actor !== null && (typeof actor !== 'string' || !tokenPattern.test(actor))) throw input();
  if (nodeId !== null && (typeof nodeId !== 'string' || !nodeIdPattern.test(nodeId))) throw input();
  if (now !== undefined && typeof now !== 'function') throw input();
  if (delegate !== undefined && typeof delegate !== 'function') throw input();
  const nowIso = () => (now ? String(now()) : new Date().toISOString());
  const nowMs = () => {
    const raw = now ? now() : new Date().toISOString();
    const parsed = raw instanceof Date ? raw.getTime() : typeof raw === 'number' ? raw : Date.parse(/** @type {string} */ (raw));
    return Number.isFinite(parsed) ? parsed : Date.now();
  };
  /** @type {NormalizedFrom} */
  const identity = { nodeId, participantId: /** @type {string} */ (participantId), actor };

  // Every decoded A2A message in one run journal (unfiltered), for offer /
  // answer lookups. Read-only.
  /**
   * @param {string} runId
   * @returns {DecodedMessage[]}
   */
  function scan(runId) {
    if (!isUuid(runId)) throw input();
    return /** @type {DecodedMessage[]} */ (journalViews(runs, runId).map(decodeA2AView).filter(Boolean));
  }

  /**
   * @param {string} runId
   * @param {string} messageId
   * @returns {DecodedMessage | null}
   */
  function findInJournal(runId, messageId) {
    return scan(runId).find((m) => messageKeyOf(m) === messageId) ?? null;
  }

  /**
   * @param {string} runId
   * @param {string} envelopeId
   * @returns {string | undefined}
   */
  function journalEventIdFor(runId, envelopeId) {
    const found = findInJournal(runId, envelopeId);
    return found ? found.eventId : undefined;
  }

  /**
   * @param {string} runId
   * @param {string} eventId
   * @returns {boolean}
   */
  function eventExistsInRun(runId, eventId) {
    return journalViews(runs, runId).some((view) => view.eventId === eventId);
  }

  // Send one envelope over the journal. Missing id/sentAt/from are filled
  // from this channel's identity; a caller-supplied version/kind/protocol is
  // validated as-is (refusals throw before any write — zero writes).
  // opts.operation overrides the store operation-id (negotiation answers);
  // opts.journalReplyTo pins the journal reply linkage.
  /**
   * @param {A2AEnvelopeInput} inputEnvelope
   * @param {SendOpts} [opts]
   * @returns {SendResult}
   */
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
    const runId = /** @type {string} */ (envelope.runId);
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
    /** @type {string | undefined} */
    let journalReplyTo = opts.journalReplyTo;
    if (journalReplyTo === undefined) {
      if (envelope.kind === 'decision') {
        journalReplyTo = envelope.payload.questionEventId;
      } else if (envelope.kind === 'result' && eventExistsInRun(runId, /** @type {string} */ (envelope.payload.receiptEventId))) {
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

  /**
   * @param {{ runId?: string, cursor?: string, limit?: number }} [args]
   * @returns {PollResult}
   */
  function inbox({ runId, cursor, limit } = {}) {
    return new A2AMailbox(runs, { runId, participantId: /** @type {string} */ (participantId), nodeId }).poll({ cursor, limit });
  }

  // Presence-backed discovery (read-only): live participants of a project
  // (optionally run-scoped) with freshness and derived capabilities.
  // Expired presence is already pruned by listPresence().
  /**
   * @param {{ projectSessionId?: string, runId?: string }} [args]
   * @returns {DiscoverResult}
   */
  function discover({ projectSessionId, runId } = {}) {
    if (!isUuid(projectSessionId)) throw input();
    if (runId !== undefined && !isUuid(runId)) throw input();
    if (typeof runs.listPresence !== 'function') throw fail('E_POLICY', 'Presence reads are not available on this store.');
    const listed = runs.listPresence({ projectSessionId, ...(runId ? { runId } : {}) });
    if (listed?.state !== 'found') {
      return { state: 'unavailable', projectSessionId, runId: runId ?? null, participants: [] };
    }
    /** @type {GrantLoose[]} */
    let grants = [];
    if (runId && typeof runs.listGrants === 'function') {
      try {
        grants = runs.listGrants({ runId }).grants ?? [];
      } catch (err) {
        const errObj = /** @type {{ code?: unknown } | null | undefined} */ (err);
        if (!['E_NOT_FOUND', 'E_SCOPE'].includes(/** @type {'E_NOT_FOUND' | 'E_SCOPE'} */ (errObj?.code))) throw err;
        grants = [];
      }
    }
    /** @type {Map<string, string>} */
    const grantByParticipant = new Map(grants.map((g) => [g.participantId, g.role]));
    const roleCapabilities = /** @type {Record<string, readonly string[]>} */ (ROLE_CAPABILITIES);
    const atMs = nowMs();
    const participants = (listed.participants ?? []).map((row) => {
      const effective = row.effectiveParticipantId;
      const grantRole = grantByParticipant.get(effective) ?? null;
      /** @type {string[]} */
      let capabilities;
      /** @type {string} */
      let capabilitySource;
      /** @type {string | null} */
      let role;
      const declared = Array.isArray(row.meta?.capabilities)
        ? row.meta.capabilities.filter((cap) => typeof cap === 'string' && capabilityPattern.test(cap)).slice(0, 16)
        : null;
      if (declared) {
        capabilities = declared; capabilitySource = 'presence-meta'; role = grantRole ?? row.role ?? null;
      } else if (grantRole) {
        role = grantRole; capabilities = [.../** @type {readonly string[]} */ (roleCapabilities[grantRole])]; capabilitySource = 'grants';
      } else if (runId) {
        // No grants on this run: legacy mode (roleOf) — every project-
        // authorized participant keeps full pre-grant rights.
        role = 'owner'; capabilities = [...ROLE_CAPABILITIES.owner]; capabilitySource = 'legacy-owner';
      } else if (row.role && RUN_ROLES.includes(/** @type {'viewer' | 'editor' | 'coordinator' | 'owner'} */ (row.role))) {
        role = row.role; capabilities = [.../** @type {readonly string[]} */ (roleCapabilities[row.role])]; capabilitySource = 'presence-role';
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

  /**
   * @param {DecodedMessage[]} messages
   * @param {string} offerId
   * @returns {DecodedMessage[]}
   */
  function answersFor(messages, offerId) {
    return messages.filter((m) => (m.kind === 'accept' || m.kind === 'reject')
      && m.envelope.replyTo === offerId);
  }

  /**
   * @param {string} runId
   * @param {string} offerId
   * @returns {{ messages: DecodedMessage[], offer: DecodedMessage | null }}
   */
  function findOffer(runId, offerId) {
    const messages = scan(runId);
    const offer = messages.find((m) => m.kind === 'delegate' && messageKeyOf(m) === offerId) ?? null;
    return { messages, offer };
  }

  /**
   * @param {DecodedMessage} offer
   * @returns {void}
   */
  function assertOfferee(offer) {
    if (!isAddressedTo(offer.envelope, { participantId: /** @type {string} */ (participantId), nodeId })) {
      throw fail('E_FORBIDDEN', 'This channel is not the offeree of the delegate offer.');
    }
  }

  // Mirrors registerFollowup's id derivation in persistent-runs
  // (hash([projectSessionId, {idempotencyKey}]) — the same derivation
  // mission-supervisor.mjs exports as expectedFollowupId): lets a replayed
  // accept name the exact reservation/session without dispatching again.
  /** @type {(projectSessionIdValue: string, idempotencyKey: string) => string} */
  const expectedFollowupId = (projectSessionIdValue, idempotencyKey) =>
    createHash('sha256').update(JSON.stringify([projectSessionIdValue, { idempotencyKey }])).digest('hex');

  /**
   * @param {string} runId
   * @param {string} projectSessionIdValue
   * @param {string} idempotencyKey
   * @returns {{ followupId: string, sessionId: string | null }}
   */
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
  /**
   * @param {{ runId?: string, offerId?: string, note?: string }} [args]
   * @returns {Promise<AcceptOfferResult>}
   */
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
    /** @type {{ followupId: string, [key: string]: unknown } | null} */
    let reservation = null;
    const beforeLaunch = () => {
      reservation = runs.reserveDelegation(targetRunId, offer.envelope.projectSessionId, idempotencyKey);
      return /** @type {{ followupId: string }} */ (reservation);
    };
    const delegatePayload = /** @type {DelegatePayload} */ (offer.envelope.payload);
    /** @type {DelegateFields} */
    const fields = {
      role: delegatePayload.role,
      access: delegatePayload.access,
      task: delegatePayload.task,
      acceptance: delegatePayload.acceptance,
      idempotencyKey,
      ...(delegatePayload.workspace ? { workspace: delegatePayload.workspace } : {}),
    };
    const launched = await delegate(fields, beforeLaunch);
    return {
      offerId, messageId: sent.messageId, eventId: sent.eventId,
      followupId: launched?.followupId ?? /** @type {{ followupId: string } | null} */ (reservation)?.followupId ?? null,
      sessionId: launched?.sessionId ?? null,
      alreadyAccepted: false,
      reused: Boolean(launched?.reused),
      offer: offer.envelope,
    };
  }

  // Reject a delegate offer: recorded, closes the offer, launches nothing.
  // Replay returns the recorded rejection; rejecting an accepted offer
  // conflicts.
  /**
   * @param {{ runId?: string, offerId?: string, reason?: string }} [args]
   * @returns {RejectOfferResult}
   */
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
  /**
   * @param {unknown} envelopeOrMessage
   * @returns {{ receiptEventId: string, evidence: unknown }}
   */
  function evidenceForResult(envelopeOrMessage) {
    const messageObj = /** @type {{ envelope?: NormalizedEnvelope | null } | null | undefined} */ (envelopeOrMessage);
    const envelope = /** @type {NormalizedEnvelope} */ (messageObj?.envelope ?? envelopeOrMessage);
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

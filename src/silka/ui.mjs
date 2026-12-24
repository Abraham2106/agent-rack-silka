/// <reference path="./ui/react.d.ts" />
import React, { useEffect, useRef, useState } from 'react';
import { Box, Text, render, useApp, useInput, useStdout } from 'ink';
import { redirectSession, sendToSession } from './commands.mjs';
import { clip, formatDuration, isBusy, nestSessions, statusIcon } from './format.mjs';
import { readMeta, rememberSession } from './hub.mjs';
import { describeNetError, isConnectionError } from './hub-link.mjs';
import {
  MODIFY_OTHER_KEYS_OFF,
  MODIFY_OTHER_KEYS_ON,
  MOUSE_OFF,
  MOUSE_ON,
  installInputFix,
  isSendNowKey,
} from './keys.mjs';
import { appendNote, unreadSessionIds } from './notes.mjs';
import { readOrigins } from './origin.mjs';
import { listQueue, removeQueued } from './queue.mjs';
import { readStore } from './state.mjs';
import { createWorkspaceScanner } from './ui/scanner.mjs';
import { readConversation } from './transcript.mjs';
import { buildChatRows, flattenChatRows, renderChat } from './ui/chat.mjs';
import { PICKER_ROWS, renderComposer } from './ui/entry.mjs';
import { FIRST_VIEW, ensembleFooterKeys, ensembleHint, ensembleKey, ensembleScreen, isEnsemblesKey, renderEnsembles } from './ui/ensembles.mjs';
import { keyHints, segLine } from './ui/paint.mjs';
import { animOn, c, palette, shimmerSegments, SPINNER, statusTone } from './ui/theme.mjs';
import { cachedModels, loadModels, pickerItems, recentModels, rememberRecentModel, setDefaultModel } from './models.mjs';
import { loadSilkaConfig } from './hub.mjs';
import { renderHelp } from './ui/help.mjs';
import { renderSessionList } from './ui/list.mjs';
import {
  loadReviewInbox,
  renderReviewDetail,
  renderReviewInbox,
  reviewBannerFromError,
  reviewBannerFromResult,
  reviewComposerLine,
  reviewDetailLines,
  reviewFooterKeys,
  reviewWorkspace,
} from './ui/review.mjs';
import { renderStatus } from './ui/status.mjs';
import { createHubCallAdapter } from './tasks/hub-call.mjs';
import { createReviewService } from './review/service.mjs';

/** @typedef {import('./ui/workspace-worker.mjs').UiSession} UiSession */
/** @typedef {import('./ui/list.mjs').QueueItem} QueueItem */
/** @typedef {import('./ui/chat.mjs').ChatEvent} ChatEvent */
/** @typedef {{ sessionId: string, agentId: string, status: string, turnCount?: number }} SessionLike */
/** @typedef {{ text: string, color: string, finished?: boolean, hub?: boolean }} Banner */
/** @typedef {{ rows?: number, columns?: number, on?: (event: string, listener: () => void) => unknown, off?: (event: string, listener: () => void) => unknown }} StdoutLike */
/** @typedef {{ createSession: (agent: string, prompt: string, workspace: string, model?: string) => Promise<{ sessionId?: string } | null>, getSessionStatus: (sessionId: string) => Promise<UiSession>, listSessions: () => Promise<UiSession[]>, cancelSession: (sessionId: string) => Promise<unknown>, sendInput: (sessionId: string, message: string) => Promise<unknown>, getSessionLogTail: (sessionId: string, count: number) => Promise<import('./tasks/hub-call.mjs').HubLogPage>, getSessionLogs: (sessionId: string, cursor?: number, limit?: number) => Promise<import('./tasks/hub-call.mjs').HubLogPage>, close: () => Promise<void> }} UiClient */
/** @typedef {{ agent?: string, error?: string, total?: number, models: import('./ui/entry.mjs').PickerItem[], loading?: boolean }} ModelCatalog */

const h = React.createElement;

/**
 * The exact stop of the terminal: if the layout is passed, Ink is a scrollback.
 * @param {number} termRows @param {{ composerInner?: number }} [opts]
 * @returns {{ rows: number, header: number, body: number, composer: number, banner: number, footer: number }}
 */
export function frameLayout(termRows, { composerInner = 2 } = {}) {
  const rows = Math.max(1, Number(termRows) || 1);
  const header = rows >= 12 ? 2 : rows >= 1 ? 1 : 0;
  const footer = rows >= 3 ? 1 : 0;
  const banner = rows >= 4 ? 1 : 0;
  const room = rows - header - footer - banner;
  let composer = 0;
  let body = 0;
  if (room < 4) body = Math.max(0, room);
  else {
    composer = Math.max(3, Math.min(composerInner + 2, room - 1));
    body = room - composer;
  }
  const used = header + body + composer + banner + footer;
  if (used < rows) body += rows - used;
  if (used > rows) body = Math.max(0, body - (used - rows));
  return { rows, header, body, composer, banner, footer };
}

/**
 * Stretches: the key highlights, the action is attenuated. They are cut if they do not fit.
 * @param {number} width @returns {import('./ui/paint.mjs').Seg[]}
 */
export function footerKeys(width) {
  /** @type {Array<[string, string]>} */
  const keys = [['tab', 'switch'], ['n', 'new'], ['r', 'review'], ['e', 'status'], ['m', 'note'], ['c', 'cancel'], ['/', 'search'], ['ctrl+b', 'list'], ['?', 'help'], ['q', 'quit'], ['ctrl+e', 'ensembles']];
  return keyHints(keys, width);
}

/** @param {Record<string, string | undefined>} [env] @returns {import('ink').RenderOptions} */
export function uiRenderOptions(env = process.env) {
  const fullscreen = env.SILKA_NO_FULLSCREEN !== '1';
  return {
    alternateScreen: fullscreen,
    maxFps: 30,
    incrementalRendering: true,
    kittyKeyboard: fullscreen ? { mode: 'auto' } : undefined,
  };
}

/** @param {string | null | undefined} sessionId @returns {QueueItem[]} */
function pendingQueue(sessionId) {
  return /** @type {QueueItem[]} */ (listQueue(/** @type {string} */ (sessionId)).filter((item) => item.status === 'pending'));
}

const FLASH_MS = 2400;
const ENSEMBLES_MS = 3000;

/**
 * @param {{ client: UiClient, port: number, agents: string[], models?: Record<string, string> }} props
 * @returns {unknown}
 */
export function App({ client, port, agents, models = {} }) {
  const { exit } = useApp();
  /** @type {{ stdout: StdoutLike }} */
  const { stdout } = useStdout();
  const [term, setTerm] = useState(() => ({
    rows: stdout?.rows || 24,
    columns: stdout?.columns || 100,
  }));
  const rows = term.rows;
  const columns = term.columns;
  const [sessions, setSessions] = useState(/** @type {UiSession[]} */ ([]));
  const [selectedId, setSelectedId] = useState(/** @type {string | null} */ (null));
  const [chat, setChat] = useState(/** @type {{ id: string | null, events: ChatEvent[] }} */ ({ id: null, events: [] }));
  const [draft, setDraft] = useState('');
  const [field, setField] = useState('');
  const [query, setQuery] = useState('');
  const [queues, setQueues] = useState(/** @type {Record<string, QueueItem[]>} */ ({}));
  const [banner, setBanner] = useState(/** @type {Banner | null} */ (null));
  const [meta, setMeta] = useState(() => readMeta(port));
  const [origins, setOrigins] = useState(() => /** @type {Record<string, import('./ui/list.mjs').SessionOrigin>} */ (readOrigins()));
  const [noted, setNoted] = useState(() => /** @type {Set<string>} */ (unreadSessionIds()));
  const [, setHubOk] = useState(true);
  const [mode, setMode] = useState('main');
  const [wizard, setWizard] = useState(/** @type {import('./ui/entry.mjs').WizardState | null} */ (null));
  const [board, setBoard] = useState(/** @type {import('./ui/workspace-worker.mjs').WorkspaceBoard | null} */ (null));
  const [hotIds, setHotIds] = useState(() => /** @type {Set<string>} */ (new Set()));
  const [listHidden, setListHidden] = useState(true);
  const [expanded, setExpanded] = useState(() => /** @type {Set<string>} */ (new Set()));
  const [focus, setFocus] = useState(0);
  const [pinned, setPinned] = useState(true);
  const [queueId, setQueueId] = useState(/** @type {string | null} */ (null));
  const [frameTick, setFrameTick] = useState(0);
  const [flashes, setFlashes] = useState(/** @type {Record<string, import('./ui/list.mjs').SessionFlash>} */ ({}));
  const prevStatusRef = useRef(/** @type {Map<string, string>} */ (new Map()));
  const [catalogs, setCatalogs] = useState(/** @type {Record<string, ModelCatalog>} */ ({}));
  const [defaults, setDefaults] = useState(() => ({ ...models }));
  const [reviewItems, setReviewItems] = useState(/** @type {import('./ui/review.mjs').InboxItem[]} */ ([]));
  const [reviewIndex, setReviewIndex] = useState(0);
  const [reviewWs, setReviewWs] = useState('');
  const [reviewDetail, setReviewDetail] = useState(/** @type {string[]} */ ([]));
  const [ensembles, setEnsembles] = useState(/** @type {import('./ui/ensembles.mjs').EnsembleData} */ ({ maps: null, activity: [], error: '' }));
  const [ensembleView, setEnsembleView] = useState(FIRST_VIEW);

  const sessionsRef = useRef(/** @type {UiSession[]} */ ([]));
  const selectedIdRef = useRef(/** @type {string | null} */ (null));
  const draftRef = useRef('');
  const fieldRef = useRef('');
  const queryRef = useRef('');
  const wizardRef = useRef(/** @type {import('./ui/entry.mjs').WizardState | null} */ (null));
  const modeRef = useRef('main');
  const orderRef = useRef(/** @type {import('./ui/list.mjs').OrderedSession[]} */ ([]));
  const editingRef = useRef(false);
  const listHiddenRef = useRef(true);
  const pinnedRef = useRef(true);
  const focusRef = useRef(0);
  const rowsRef = useRef(/** @type {import('./ui/chat.mjs').ChatRow[]} */ ([]));
  const queueIdRef = useRef(/** @type {string | null} */ (null));
  const pageRef = useRef(8);
  const signatureRef = useRef('');
  const hubDownRef = useRef(false);
  const reviewIndexRef = useRef(0);
  const reviewItemsRef = useRef(/** @type {import('./ui/review.mjs').InboxItem[]} */ ([]));
  const reviewWsRef = useRef('');
  const ensemblesRef = useRef(ensembles);
  const ensembleViewRef = useRef(ensembleView);

  sessionsRef.current = sessions;
  selectedIdRef.current = selectedId;
  draftRef.current = draft;
  fieldRef.current = field;
  queryRef.current = query;
  wizardRef.current = wizard;
  modeRef.current = mode;
  listHiddenRef.current = listHidden;
  pinnedRef.current = pinned;
  focusRef.current = focus;
  queueIdRef.current = queueId;
  reviewIndexRef.current = reviewIndex;
  reviewItemsRef.current = reviewItems;
  reviewWsRef.current = reviewWs;
  ensemblesRef.current = ensembles;
  ensembleViewRef.current = ensembleView;

  /**
   * Sessions that went from working to finishing: pulse on the list and warning.
   * @param {UiSession[]} sessionsNow
   */
  function noteFinished(sessionsNow) {
    const prev = prevStatusRef.current;
    const first = prev.size === 0;
    /** @type {UiSession[]} */
    const done = [];
    for (const session of sessionsNow) {
      const was = prev.get(session.sessionId);
      if (!first && was && isBusy(was) && !isBusy(session.status)) done.push(session);
      prev.set(session.sessionId, session.status);
    }
    if (!done.length) return;
    const until = Date.now() + FLASH_MS;
    setFlashes((all) => ({ ...all, ...Object.fromEntries(done.map((s) => [s.sessionId, { ok: s.status === 'completed', until }])) }));
    const last = /** @type {UiSession} */ (done[done.length - 1]);
    const ok = last.status === 'completed';
    const extra = done.length > 1 ? ` (+${done.length - 1})` : '';
    setBanner({
      text: `${ok ? '✓' : '✗'} ${last.agentId} ${ok ? 'finished' : last.status === 'cancelled' ? 'was cancelled' : 'failed'} · ${formatDuration(last)}${extra}`,
      color: ok ? 'green' : 'red',
      finished: true,
    });
  }

  /** @param {unknown} err */
  function fail(err) {
    setBanner({ text: err instanceof Error ? err.message : String(err), color: 'red' });
  }

  /** @param {UiSession[]} [sessionsNow] @returns {Record<string, QueueItem[]>} */
  function queuesFrom(sessionsNow = sessionsRef.current) {
    /** @type {Record<string, QueueItem[]>} */
    const next = {};
    for (const session of sessionsNow) {
      const items = /** @type {QueueItem[]} */ (listQueue(session.sessionId).filter((item) => item.status !== 'delivered'));
      if (items.length) next[session.sessionId] = items;
    }
    return next;
  }

  /** @param {UiSession[]} [sessionsNow] */
  function publishQueues(sessionsNow = sessionsRef.current) {
    setQueues(queuesFrom(sessionsNow));
  }

  useEffect(() => {
    if (!stdout?.on) return undefined;
    const apply = () => setTerm({
      rows: stdout.rows || 24,
      columns: stdout.columns || 100,
    });
    apply();
    stdout.on('resize', apply);
    return () => stdout.off?.('resize', apply);
  }, [stdout]);

  // The animation clock only runs if something moves: a working session or a pulse
  // of "finished." Freeze, the TUI does not repaint (zero CPU).
  const anyBusy = sessions.some((s) => isBusy(s.status));
  const hasFlash = Object.keys(flashes).length > 0;
  useEffect(() => {
    if (!animOn()) {
      // No animations: the pulse is fixed and removes itself.
      if (!hasFlash) return undefined;
      const done = setTimeout(() => setFlashes({}), FLASH_MS);
      return () => clearTimeout(done);
    }
    if (!anyBusy && !hasFlash) return undefined;
    const timer = setInterval(() => {
      setFrameTick((n) => n + 1);
      setFlashes((all) => {
        const now = Date.now();
        const kept = Object.fromEntries(Object.entries(all).filter(([, f]) => f.until > now));
        return Object.keys(kept).length === Object.keys(all).length ? all : kept;
      });
    }, 100);
    return () => clearInterval(timer);
  }, [anyBusy, hasFlash]);

  /**
   * Agent catalogue: First what's in cache (instant), then the CLI if it's old.
   * @param {string} agent
   */
  function loadCatalog(agent) {
    setCatalogs((all) => ({ ...all, [agent]: { ...cachedModels(agent), loading: true } }));
    loadModels(agent)
      .then((cat) => setCatalogs((all) => ({ ...all, [agent]: { ...cat, loading: false } })))
      .catch((err) => setCatalogs((all) => /** @type {Record<string, ModelCatalog>} */ ({ ...all, [agent]: { ...(all[agent] || {}), loading: false, error: err.message } })));
  }

  /**
   * @param {import('./ui/entry.mjs').WizardState | null} current
   * @returns {import('./ui/entry.mjs').PickerData | null}
   */
  function pickerFor(current) {
    if (!current || current.step !== 'model') return null;
    /** @type {ModelCatalog} */
    const cat = catalogs[current.agent] || { models: [], loading: true };
    const items = (/** @type {(cat: ModelCatalog, opts: { query?: string, defaultModel?: string, recents: string[] }) => import('./ui/entry.mjs').PickerItem[]} */ (pickerItems))(cat, { query: current.model, defaultModel: defaults[current.agent] || '', recents: recentModels(current.agent) });
    return { items, total: cat.total ?? cat.models?.length ?? 0, loading: cat.loading, error: cat.error };
  }

  useEffect(() => {
    if (!selectedId && sessions[0]) setSelectedId((/** @type {UiSession} */ (sessions[0])).sessionId);
    else if (selectedId && sessions.length && !sessions.some((session) => session.sessionId === selectedId)) {
      setSelectedId((/** @type {UiSession} */ (sessions[0])).sessionId);
    }
  }, [sessions, selectedId]);

  useEffect(() => {
    let cancel = false;
    let running = false;
    let painted = false;
    // When a new scan comes, it is already repainted, without waiting for the next cycle.
    const scanner = createWorkspaceScanner({ onUpdate: () => { signatureRef.current = ''; tick(); } });

    async function tick() {
      if (running || cancel) return;
      running = true;
      try {
        const list = await client.listSessions();
        if (cancel) return;
        const sessionsNow = Array.isArray(list) ? list : [];
        // First picture: paint the list already (the hub responds in ms).
        // workspace (git, conflicts) comes later without blocking the list.
        if (!painted) {
          painted = true;
          setSessions(sessionsNow);
          setOrigins(/** @type {Record<string, import('./ui/list.mjs').SessionOrigin>} */ (readOrigins()));
          setHubOk(true);
        }
        const queuedMap = queuesFrom(sessionsNow);
        /** @type {Set<string>} */
        const dirs = new Set();
        const selectedNow = sessionsNow.find((session) => session.sessionId === selectedIdRef.current) ?? sessionsNow[0];
        if (selectedNow?.workspace) dirs.add(selectedNow.workspace);
        for (const session of sessionsNow) {
          if (isBusy(session.status) && session.workspace) dirs.add(session.workspace);
        }
        // git runs on another thread at another rate (every 3 s or on state change); here, only
        // The last result is used, so the keyboard never awaits git.
        const statusSig = `${selectedNow?.workspace || ''}|${sessionsNow.map((s) => `${s.sessionId}:${s.status}`).join(',')}`;
        scanner.request({ dirs: [...dirs], sessions: sessionsNow, selectedWorkspace: selectedNow?.workspace || '' }, statusSig);
        const { hot, board: nextBoard, clear: clearBoard } = scanner.latest();

        const currentId = selectedIdRef.current;
        const current = sessionsNow.find((session) => session.sessionId === currentId) ?? sessionsNow[0];
        /** @type {ChatEvent[]} */
        let events = [];
        if (current) {
          /** @type {Array<Record<string, unknown>>} */
          let tasks = [];
          if (current.workspace) {
            try {
              tasks = readStore(current.workspace).tasks.map((/** @type {{ workspace?: string }} */ task) => ({ ...task, workspace: task.workspace || current.workspace }));
            } catch { tasks = []; }
          }
          events = (/** @type {(sessionId: string, opts: { tasks: unknown[], sessions: UiSession[] }) => ChatEvent[]} */ (readConversation))(current.sessionId, { tasks, sessions: sessionsNow });
        }
        if (cancel || (current && selectedIdRef.current && selectedIdRef.current !== current.sessionId)) return;
        const sign = [
          sessionsNow.map((session) => `${session.sessionId}:${session.status}:${session.turnCount || 0}`).join(','),
          events.map((event) => event.id).join(','),
          Object.entries(queuedMap).map(([id, items]) => `${id}:${items.map((item) => `${item.id}${item.now ? '!' : ''}`).join(',')}`).join('|'),
          [...hot].sort().join(','),
        ].join('#');
        if (hubDownRef.current) {
          // The connection returned: the warning is removed even if nothing else has changed.
          hubDownRef.current = false;
          setHubOk(true);
          setBanner((b) => (b?.hub ? null : b));
        }
        if (sign === signatureRef.current) return;
        signatureRef.current = sign;
        noteFinished(sessionsNow);
        setSessions(sessionsNow);
        setMeta(readMeta(port));
        setOrigins(/** @type {Record<string, import('./ui/list.mjs').SessionOrigin>} */ (readOrigins()));
        setNoted(/** @type {Set<string>} */ (unreadSessionIds()));
        setHubOk(true);
        setQueues(queuedMap);
        setHotIds(hot);
        setBoard(clearBoard ? null : nextBoard);
        setChat(current ? { id: current.sessionId, events } : { id: null, events: [] });
      } catch (err) {
        if (!cancel) {
          setHubOk(false);
          if (isConnectionError(err)) {
            // The link reconnects only in the next cycle; here it is only noticed.
            hubDownRef.current = true;
            signatureRef.current = '';
            setBanner({ text: `Lost connection to the hub · reconnecting… (${describeNetError(err)})`, color: 'yellow', hub: true });
          } else {
            fail(err);
          }
        }
      } finally {
        running = false;
      }
    }

    tick();
    // The sessions cost ~ 10 ms to the hub: they can be ordered at menud. git goes apart (scanner).
    const timer = setInterval(tick, 500);
    return () => {
      cancel = true;
      clearInterval(timer);
      scanner.close();
    };
  }, [client, port]);

  // The journal is read only while somebody looks at it. Not in a thread, like git: one that is
  // stopped in the middle of a read leaves the lock behind, and the hub needs it.
  const watching = mode === 'ensembles';
  const watched = watching && ensembleView.open ? ensembleView.pick : null;
  useEffect(() => {
    if (!watching) return undefined;
    let cancel = false;
    const reader = import('./ensemble-page.mjs').then((page) => ({ read: page.ensembleReader(), activity: page.workerActivity }));
    const read = () => reader.then((from) => {
      if (cancel) return;
      const maps = from.read();
      const project = maps.find((map) => map.agents.some((agent) => agent.sessionId === watched))?.projectSessionId;
      setEnsembles({ maps, activity: watched && project ? from.activity(project, watched) : [], error: '' });
    }).catch((err) => {
      if (!cancel) setEnsembles((old) => ({ ...old, error: err instanceof Error ? err.message : String(err) }));
    });
    void read();
    const timer = setInterval(read, ENSEMBLES_MS);
    return () => { cancel = true; clearInterval(timer); };
  }, [watching, watched]);

  /** @returns {UiSession | null} */
  function selectedSession() {
    const id = selectedIdRef.current;
    return sessionsRef.current.find((item) => item.sessionId === id) || null;
  }

  function enqueueDraft() {
    const session = selectedSession();
    const text = draftRef.current.trim();
    if (!session) {
      setBanner({ text: 'No session selected.', color: 'red' });
      return false;
    }
    if (!text) return false;
    try {
      (/** @type {(session: UiSession, opts: { text?: string, messageId?: string, author?: string, now?: boolean }) => { interrupted: boolean }} */ (sendToSession))(session, { text, author: 'tú', now: false });
      editingRef.current = false;
      setDraft('');
      setQueueId(null);
      setPinned(true);
      signatureRef.current = '';
      publishQueues();
      setBanner({ text: 'Queued until the current turn ends.', color: 'yellow' });
      return true;
    } catch (err) {
      fail(err);
      return false;
    }
  }

  /** @param {number} step @returns {boolean} */
  function moveQueue(step) {
    const id = selectedIdRef.current;
    const items = pendingQueue(id);
    if (!items.length || draftRef.current.trim()) return false;
    const current = items.findIndex((item) => item.id === queueIdRef.current);
    const index = current < 0 ? items.length : current;
    const next = index + step;
    if (next < 0) return true;
    if (next >= items.length) {
      setQueueId(null);
      return step > 0;
    }
    setQueueId((/** @type {QueueItem} */ (items[next])).id);
    return true;
  }

  function dropQueued() {
    const id = selectedIdRef.current;
    if (!id) return;
    if (draftRef.current.trim()) {
      editingRef.current = false;
      setDraft('');
      return;
    }
    const picked = queueIdRef.current;
    const target = picked
      ? pendingQueue(id).find((item) => item.id === picked)
      : pendingQueue(id).at(-1);
    if (!target) return;
    removeQueued(id, target.id);
    setQueueId(null);
    signatureRef.current = '';
    publishQueues();
    setBanner({ text: 'Message removed from the queue.', color: 'yellow' });
  }

  function deliverNow() {
    const session = selectedSession();
    if (!session) {
      setBanner({ text: 'No session selected.', color: 'red' });
      return;
    }
    const picked = queueIdRef.current;
    const pendingText = draftRef.current.trim();
    try {
      const result = picked && !pendingText
        ? (/** @type {(session: UiSession, opts: { text?: string, messageId?: string, author?: string, now?: boolean }) => { interrupted: boolean }} */ (sendToSession))(session, { messageId: picked, author: 'tú', now: true })
        : (/** @type {(session: UiSession, opts: { text?: string, messageId?: string, author?: string, now?: boolean }) => { interrupted: boolean }} */ (sendToSession))(session, { text: pendingText, author: 'tú', now: true });
      setDraft('');
      setQueueId(null);
      setPinned(true);
      signatureRef.current = '';
      publishQueues();
      const text = result.interrupted
        ? 'Enviado ya. Retoma en cuanto suelte la herramienta.'
        : 'The turn already ended; sending a regular follow-up.';
      setBanner({ text, color: result.interrupted ? 'green' : 'yellow' });
    } catch (err) {
      fail(err);
    }
  }

  function toggleTool() {
    const list = rowsRef.current;
    const index = pinnedRef.current ? list.length - 1 : focusRef.current;
    const row = list[index];
    if (!row?.toolId || (row.kind !== 'tool' && row.kind !== 'detail')) return false;
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(/** @type {string} */ (row.toolId))) next.delete(/** @type {string} */ (row.toolId));
      else next.add(/** @type {string} */ (row.toolId));
      return next;
    });
    setPinned(false);
    return true;
  }

  /** @param {number} delta */
  function moveChat(delta) {
    const last = Math.max(0, rowsRef.current.length - 1);
    const base = pinnedRef.current ? last : focusRef.current;
    const next = Math.min(last, Math.max(0, base + delta));
    focusRef.current = next;
    setFocus(next);
    const atEnd = next >= last;
    pinnedRef.current = atEnd;
    setPinned(atEnd);
  }

  async function cancelSelected() {
    const id = selectedIdRef.current;
    if (!id) {
      setBanner({ text: 'No session selected.', color: 'red' });
      return;
    }
    try {
      await client.cancelSession(id);
      setBanner({ text: `Cancelling ${id.slice(0, 8)}.`, color: 'yellow' });
    } catch (err) {
      fail(err);
    }
  }

  async function createFromWizard() {
    const current = wizardRef.current;
    if (!current?.agent || !(/** @type {string} */ (current.prompt)).trim()) {
      setBanner({ text: 'A new session needs an agent and a prompt.', color: 'red' });
      return;
    }
    try {
      const model = String(current.chosen || '').trim();
      const prompt = (/** @type {string} */ (current.prompt)).trim();
      if (model) rememberRecentModel(current.agent, model);
      const created = await client.createSession(current.agent, prompt, process.cwd(), model || undefined);
      const sessionId = created?.sessionId;
      if (!sessionId) throw new Error('The hub did not return a sessionId.');
      rememberSession(port, sessionId, { prompt, model });
      setMeta(readMeta(port));
      setSelectedId(sessionId);
      setWizard(null);
      setBanner({ text: `Session ${sessionId.slice(0, 8)} created.`, color: 'green' });
    } catch (err) {
      fail(err);
    }
  }

  /** @param {string} [ws] @returns {import('./ui/review.mjs').InboxItem[]} */
  function refreshReviewInbox(ws = reviewWsRef.current) {
    if (!ws) return [];
    const { items } = loadReviewInbox(ws);
    setReviewItems(items);
    reviewItemsRef.current = items;
    const at = Math.min(reviewIndexRef.current, Math.max(0, items.length - 1));
    setReviewIndex(at);
    reviewIndexRef.current = at;
    return items;
  }

  function openReviewInbox() {
    const session = selectedSession();
    const ws = reviewWorkspace(session, board);
    setReviewWs(ws);
    reviewWsRef.current = ws;
    const { items } = loadReviewInbox(ws);
    setReviewItems(items);
    reviewItemsRef.current = items;
    setReviewIndex(0);
    reviewIndexRef.current = 0;
    setReviewDetail([]);
    setMode('review');
  }

  /** @returns {import('./ui/review.mjs').InboxItem | null} */
  function reviewSelectedItem() {
    const items = reviewItemsRef.current;
    const at = reviewIndexRef.current;
    return items[at] || null;
  }

  /** @param {string} kind @param {unknown} err @param {{ noop?: boolean } | null} [res] */
  function runReviewBanner(kind, err, res) {
    const review = err ? reviewBannerFromError(err) : reviewBannerFromResult(kind, res ?? null);
    const color = (/** @type {Record<string, string>} */ ({ red: 'red', yellow: 'yellow', green: 'green' }))[review.color] || review.color;
    setBanner({ text: review.text, color });
    if (review.refresh) refreshReviewInbox();
    else if (review.staleCard) refreshReviewInbox();
  }

  function approveReviewItem() {
    const item = reviewSelectedItem();
    const ws = reviewWsRef.current;
    if (!item || !ws) {
      setBanner({ text: 'No card selected.', color: 'red' });
      return;
    }
    if (String(item.id).startsWith('wave:')) {
      setBanner({ text: 'Wave cards cannot be approved here.', color: 'yellow' });
      return;
    }
    try {
      const svc = createReviewService(ws, { actor: 'human' });
      const res = svc.approve(item.id, { version: item.version });
      runReviewBanner('Approval', null, res);
    } catch (err) {
      runReviewBanner('Approval', err);
    }
  }

  function discardReviewItem() {
    const item = reviewSelectedItem();
    const ws = reviewWsRef.current;
    if (!item || !ws) {
      setBanner({ text: 'No card selected.', color: 'red' });
      return;
    }
    if (String(item.id).startsWith('wave:')) {
      setBanner({ text: 'Wave cards cannot be discarded here.', color: 'yellow' });
      return;
    }
    try {
      const svc = createReviewService(ws, { actor: 'human' });
      const res = svc.discard(item.id, { version: item.version });
      runReviewBanner('Descarte', null, res);
    } catch (err) {
      runReviewBanner('Descarte', err);
    }
  }

  async function submitRejectNote() {
    const item = reviewSelectedItem();
    const ws = reviewWsRef.current;
    const text = fieldRef.current.trim();
    setField('');
    setMode('review');
    if (!item || !ws) {
      setBanner({ text: 'No card selected.', color: 'red' });
      return;
    }
    if (!text) {
      setBanner({ text: 'Rejection requires a note.', color: 'red' });
      return;
    }
    try {
      const svc = createReviewService(ws, { actor: 'human', callHub: createHubCallAdapter(client) });
      const res = await svc.reject(item.id, text, { version: item.version });
      runReviewBanner('Rechazo', null, res);
    } catch (err) {
      runReviewBanner('Rechazo', err);
    }
  }

  function openReviewDetail() {
    const item = reviewSelectedItem();
    const ws = reviewWsRef.current;
    if (!item || !ws) {
      setBanner({ text: 'No card selected.', color: 'red' });
      return;
    }
    setReviewDetail(reviewDetailLines(ws, item));
    setMode('review-detail');
  }

  async function submitField() {
    const text = fieldRef.current.trim();
    const id = selectedIdRef.current;
    const which = modeRef.current;
    if (!id) {
      setBanner({ text: 'No session selected.', color: 'red' });
      return;
    }
    if (!text) return;
    const session = sessionsRef.current.find((item) => item.sessionId === id);
    setField('');
    setMode('main');
    if (!session) {
      setBanner({ text: 'No session selected.', color: 'red' });
      return;
    }
    try {
      if (which === 'note') {
        (/** @type {(args: { sessionId: string, text: string }) => unknown} */ (appendNote))({ sessionId: session.sessionId, text });
        setNoted(/** @type {Set<string>} */ (unreadSessionIds()));
        setBanner({ text: 'Note saved for the manager.', color: 'green' });
        return;
      }
      const status = {
        port,
        config: { agents: Object.fromEntries(Object.entries(models).map(([agent, model]) => [agent, { model }])) },
      };
      const createdId = await redirectSession(client, status, session, text);
      setMeta(readMeta(port));
      setSelectedId(createdId);
      setBanner({ text: `Redirected ${session.sessionId.slice(0, 8)} → ${createdId.slice(0, 8)}.`, color: 'green' });
    } catch (err) {
      fail(err);
    }
  }

  useInput((input, key) => {
    const currentMode = modeRef.current;
    const currentWizard = wizardRef.current;

    if (currentMode === 'review-detail') {
      if (key.escape || key.return) setMode('review');
      return;
    }
    if (currentMode === 'review-reject') {
      if (key.escape) {
        setMode('review');
        setField('');
        return;
      }
      if (key.return) {
        void submitRejectNote();
        return;
      }
      if (key.backspace || key.delete) {
        setField((value) => value.slice(0, -1));
        return;
      }
      if (input && !key.ctrl && !key.meta) setField((value) => value + input);
      return;
    }
    if (currentMode === 'review') {
      if (key.escape || input === 'q') {
        setMode('main');
        return;
      }
      if (input === 'r') {
        refreshReviewInbox();
        setBanner({ text: 'Inbox refreshed.', color: 'green' });
        return;
      }
      if (key.upArrow) {
        const next = Math.max(0, reviewIndexRef.current - 1);
        reviewIndexRef.current = next;
        setReviewIndex(next);
        return;
      }
      if (key.downArrow) {
        const last = Math.max(0, reviewItemsRef.current.length - 1);
        const next = Math.min(last, reviewIndexRef.current + 1);
        reviewIndexRef.current = next;
        setReviewIndex(next);
        return;
      }
      if (input === 'a') {
        approveReviewItem();
        return;
      }
      if (input === 'd') {
        discardReviewItem();
        return;
      }
      if (input === 'x') {
        const item = reviewSelectedItem();
        if (!item) {
          setBanner({ text: 'No card selected.', color: 'red' });
          return;
        }
        if (String(item.id).startsWith('wave:')) {
          setBanner({ text: 'Wave cards cannot be rejected here.', color: 'yellow' });
          return;
        }
        setField('');
        setMode('review-reject');
        return;
      }
      if (key.return) {
        openReviewDetail();
        return;
      }
      return;
    }

    if (currentMode === 'ensembles') {
      const next = ensembleKey(ensemblesRef.current.maps ?? [], ensembleViewRef.current, input, key, pageRef.current);
      if (!next) { setMode('main'); return; }
      ensembleViewRef.current = next;
      setEnsembleView(next);
      return;
    }
    if (currentMode === 'help') {
      if (key.escape || input === '?' || input === 'q') setMode('main');
      return;
    }
    if (currentMode === 'status') {
      if (key.escape || input === 'e' || input === 'q') setMode('main');
      return;
    }
    if (currentMode === 'confirm') {
      if (input === 's' || input === 'S' || input === 'y' || input === 'Y') void cancelSelected();
      setMode('main');
      return;
    }
    if (currentMode === 'search') {
      if (key.escape) {
        setQuery('');
        setMode('main');
        return;
      }
      if (key.return) {
        setMode('main');
        return;
      }
      if (key.backspace || key.delete) {
        setQuery((value) => value.slice(0, -1));
        return;
      }
      if (input && !key.ctrl && !key.meta) setQuery((value) => value + input);
      return;
    }
    if (currentMode === 'steer' || currentMode === 'note') {
      if (key.escape) {
        setMode('main');
        setField('');
        return;
      }
      if (key.return) {
        void submitField();
        return;
      }
      if (key.backspace || key.delete) {
        setField((value) => value.slice(0, -1));
        return;
      }
      if (input && !key.ctrl && !key.meta) setField((value) => value + input);
      return;
    }

    if (currentWizard?.step === 'agent') {
      if (key.escape) {
        setWizard(null);
        return;
      }
      if (key.upArrow) {
        setWizard((w) => /** @type {import('./ui/entry.mjs').WizardState} */ ({ ...w, index: Math.max(0, (w?.index || 0) - 1) }));
        return;
      }
      if (key.downArrow) {
        setWizard((w) => /** @type {import('./ui/entry.mjs').WizardState} */ ({ ...w, index: Math.min(agents.length - 1, (w?.index || 0) + 1) }));
        return;
      }
      if (key.return && agents.length) {
        const agent = /** @type {string} */ (agents[currentWizard.index]);
        loadCatalog(agent);
        setWizard({ ...currentWizard, step: 'model', agent, model: '', mIndex: 0, confirmTyped: false, chosen: '' });
      }
      return;
    }
    if (currentWizard?.step === 'model') {
      const picker = pickerFor(currentWizard);
      const items = picker?.items || [];
      if (key.escape) { setWizard({ ...currentWizard, step: 'agent' }); return; }
      if (key.upArrow) { setWizard((w) => /** @type {import('./ui/entry.mjs').WizardState} */ ({ ...w, mIndex: Math.max(0, (w?.mIndex || 0) - 1) })); return; }
      if (key.downArrow) { setWizard((w) => /** @type {import('./ui/entry.mjs').WizardState} */ ({ ...w, mIndex: Math.min(Math.max(0, items.length - 1), (w?.mIndex || 0) + 1) })); return; }
      if (key.ctrl && (input === 'd' || input === String.fromCharCode(4))) {
        const target = items[currentWizard.mIndex || 0];
        if (!target) return;
        try {
          const { configPath } = loadSilkaConfig();
          setDefaultModel(configPath, currentWizard.agent, target.id);
          setDefaults((all) => ({ ...all, [currentWizard.agent]: target.id }));
          setBanner({ text: `${target.id} is now the default model for ${currentWizard.agent}.`, color: palette.ok });
        } catch (err) { fail(err); }
        return;
      }
      if (key.return) {
        const typed = String(currentWizard.model || '').trim();
        const pick = items[currentWizard.mIndex || 0];
        if (pick) {
          if (pick.available === false) setBanner({ text: `${pick.id} failed previously with your account and may fail again.`, color: palette.run });
          setWizard({ ...currentWizard, step: 'prompt', chosen: pick.id });
          return;
        }
        if (!typed) { setWizard({ ...currentWizard, step: 'prompt', chosen: '' }); return; }
        if (!currentWizard.confirmTyped) { setWizard({ ...currentWizard, confirmTyped: true }); return; }
        setWizard({ ...currentWizard, step: 'prompt', chosen: typed });
        return;
      }
      if (key.backspace || key.delete) {
        setWizard({ ...currentWizard, model: String(currentWizard.model || '').slice(0, -1), mIndex: 0, confirmTyped: false });
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setWizard((w) => /** @type {import('./ui/entry.mjs').WizardState} */ ({ ...w, model: String(w?.model || '') + input.replaceAll(String.fromCharCode(13), ''), mIndex: 0, confirmTyped: false }));
      }
      return;
    }
    if (currentWizard && currentWizard.step === 'prompt') {
      if (key.escape) {
        setWizard({ ...currentWizard, step: 'model' });
        return;
      }
      const sendPrompt = currentWizard.step === 'prompt' && key.ctrl && (key.return || input === 's' || input === 'S' || input === '\u0013');
      if (sendPrompt) {
        void createFromWizard();
        return;
      }
      if (key.return) {
        if ((/** @type {string} */ (currentWizard.step)) === 'model') setWizard({ ...currentWizard, step: 'prompt' });
        else setWizard({ ...currentWizard, prompt: `${currentWizard.prompt}\n` });
        return;
      }
      if (key.backspace || key.delete) {
        setWizard({ ...currentWizard, prompt: (/** @type {string} */ (currentWizard.prompt)).slice(0, -1) });
        return;
      }
      if (input && !key.ctrl && !key.meta) {
        setWizard({ ...currentWizard, prompt: (/** @type {string} */ (currentWizard.prompt)) + input.replaceAll('\r', '') });
      }
      return;
    }

    if (key.tab && !draftRef.current.trim()) {
      const list = orderRef.current.length ? orderRef.current : sessionsRef.current.map((session) => ({ session, depth: 0 }));
      if (!list.length) return;
      let index = list.findIndex((item) => item.session.sessionId === selectedIdRef.current);
      if (index < 0) index = 0;
      const next = /** @type {import('./ui/list.mjs').OrderedSession} */ (list[(index + (key.shift ? list.length - 1 : 1)) % list.length]);
      setSelectedId(next.session.sessionId);
      setPinned(true);
      return;
    }
    if (key.ctrl && (input === 'b' || input === 'B' || input === '\u0002')) {
      setListHidden((value) => !value);
      return;
    }
    if (isEnsemblesKey(input, key)) {
      setMode('ensembles');
      return;
    }
    if (banner) setBanner(null);

    if (key.pageUp) {
      moveChat(-pageRef.current);
      return;
    }
    if (key.pageDown) {
      moveChat(pageRef.current);
      return;
    }
    if (key.home) {
      focusRef.current = 0;
      setFocus(0);
      pinnedRef.current = false;
      setPinned(false);
      return;
    }
    if (key.end) {
      const last = Math.max(0, rowsRef.current.length - 1);
      focusRef.current = last;
      setFocus(last);
      pinnedRef.current = true;
      setPinned(true);
      return;
    }
    if (key.escape) {
      dropQueued();
      return;
    }

    const list = orderRef.current.length ? orderRef.current : sessionsRef.current.map((session) => ({ session, depth: 0 }));
    if (key.upArrow) {
      if (moveQueue(-1)) return;
      if (draftRef.current.trim()) return;
      if (listHiddenRef.current) {
        moveChat(-1);
        return;
      }
      if (!list.length) return;
      let index = list.findIndex((item) => item.session.sessionId === selectedIdRef.current);
      if (index < 0) index = 0;
      const next = /** @type {import('./ui/list.mjs').OrderedSession} */ (list[Math.max(0, index - 1)]);
      setSelectedId(next.session.sessionId);
      setPinned(true);
      return;
    }
    if (key.downArrow) {
      if (queueIdRef.current && moveQueue(1)) return;
      if (draftRef.current.trim()) return;
      if (listHiddenRef.current) {
        moveChat(1);
        return;
      }
      if (!list.length) return;
      let index = list.findIndex((item) => item.session.sessionId === selectedIdRef.current);
      if (index < 0) index = 0;
      const next = /** @type {import('./ui/list.mjs').OrderedSession} */ (list[Math.min(list.length - 1, index + 1)]);
      setSelectedId(next.session.sessionId);
      setPinned(true);
      return;
    }
    if (isSendNowKey(input, key)) {
      deliverNow();
      return;
    }
    if (key.return) {
      if (draftRef.current.trim()) enqueueDraft();
      else toggleTool();
      return;
    }
    if (key.backspace || key.delete) {
      setDraft((value) => value.slice(0, -1));
      return;
    }
    if (input === '/' && draftRef.current === '' && !key.ctrl) {
      setQuery('');
      setMode('search');
      return;
    }
    if (input === '?' && draftRef.current === '' && !key.ctrl) {
      setMode('help');
      return;
    }
    if (input === 'q' && draftRef.current === '' && !key.ctrl) {
      exit();
      return;
    }
    if (input === 'c' && draftRef.current === '' && !key.ctrl) {
      if (!selectedIdRef.current) {
        setBanner({ text: 'No session selected.', color: 'red' });
        return;
      }
      setMode('confirm');
      return;
    }
    if (input === 'i' && draftRef.current === '' && !key.ctrl) {
      setBanner({ text: 'Ctrl+Enter or Alt+Enter sends now. Enter queues the message.', color: 'yellow' });
      return;
    }
    if (input === 'm' && draftRef.current === '' && !key.ctrl) {
      if (!selectedIdRef.current) {
        setBanner({ text: 'No session selected.', color: 'red' });
        return;
      }
      setField('');
      setMode('note');
      return;
    }
    if (input === 'e' && draftRef.current === '' && !key.ctrl) {
      setMode('status');
      return;
    }
    if (input === 'r' && draftRef.current === '' && !key.ctrl) {
      openReviewInbox();
      return;
    }
    if (input === 'n' && draftRef.current === '' && !key.ctrl) {
      if (!agents.length) {
        setBanner({ text: 'No agents configured in agent-rack.config.json.', color: 'red' });
        return;
      }
      setWizard({ step: 'agent', index: 0, agent: /** @type {string} */ (agents[0]), model: '', prompt: '', mIndex: 0, chosen: '' });
      return;
    }
    if (input && !key.ctrl && !key.meta) {
      setQueueId(null);
      setDraft((value) => value + input);
    }
  });

  const selected = sessions.find((session) => session.sessionId === selectedId) ?? sessions[0] ?? null;
  const leftWidth = listHidden ? 0 : Math.max(28, Math.min(40, Math.floor(columns * 0.38)));
  const rightWidth = Math.max(20, columns - leftWidth);
  const queued = selected ? queues[selected.sessionId] ?? [] : [];
  const events = chat.id && selected && chat.id === selected.sessionId ? chat.events : [];

  let composerInner = 2;
  if (wizard?.step === 'agent') composerInner = 1 + Math.max(agents.length, 1);
  else if (wizard?.step === 'model') composerInner = 4 + PICKER_ROWS;
  else if (mode === 'confirm' || mode === 'search') composerInner = 2;
  else if (wizard?.step === 'prompt') composerInner = 4;
  else if (mode === 'steer' || mode === 'note') composerInner = 2;
  else if (mode === 'review' || mode === 'review-detail' || mode === 'ensembles') composerInner = 1;
  else if (mode === 'review-reject') composerInner = 2;
  const frame = frameLayout(rows, { composerInner });
  const bodyH = frame.body;
  pageRef.current = Math.max(1, bodyH - 3);
  const ordered = nestSessions(sessions, origins, meta);
  orderRef.current = /** @type {import('./ui/list.mjs').OrderedSession[]} */ (ordered);

  const chatInner = Math.max(8, (listHidden ? columns : rightWidth) - 3);
  const flatRows = flattenChatRows(buildChatRows(events, queued, query), expanded, chatInner);
  rowsRef.current = flatRows;

  const screen = mode === 'ensembles' ? ensembleScreen(ensembles, ensembleView, { width: Math.max(8, columns - 4), height: Math.max(1, bodyH - 2) }) : null;
  if (screen) {
    pageRef.current = screen.page;
    ensembleViewRef.current = { ...ensembleView, scroll: screen.scroll };
  }

  const panels = mode === 'status'
    ? renderStatus(h, Box, Text, { height: bodyH, columns, board })
    : mode === 'help'
      ? renderHelp(h, Box, Text, { height: bodyH, columns })
      : mode === 'review-detail'
        ? renderReviewDetail(h, Box, Text, { height: bodyH, columns, lines: reviewDetail })
        : mode === 'review' || mode === 'review-reject'
          ? renderReviewInbox(h, Box, Text, { height: bodyH, columns, items: reviewItems, index: reviewIndex })
          : screen ? renderEnsembles(h, Box, Text, { height: bodyH, lines: screen.lines }) : h(
        Box,
        { flexGrow: 1, height: bodyH, overflow: 'hidden' },
        listHidden ? null : renderSessionList(h, Box, Text, {
          ordered: /** @type {import('./ui/list.mjs').OrderedSession[]} */ (ordered), selectedId: selected?.sessionId, meta, models: defaults, origins, noted, hotIds, queues,
          width: leftWidth, height: bodyH, frame: frameTick, flashes,
        }),
        renderChat(h, Box, Text, {
          session: selected, meta, origins, models: defaults, events, queued,
          width: listHidden ? columns : rightWidth,
          height: bodyH,
          query, expanded, focus, pinned,
          selectedQueueId: queueId,
          frame: frameTick,
        }),
      );

  // Header: mark with the degraded logo, hub and workspace state, and a line below.
  const working = sessions.filter((s) => isBusy(s.status)).length;
  /** @type {import('./ui/paint.mjs').Seg[]} */
  const tabs = [];
  let tabRoom = columns - 12;
  for (const { session } of ordered) {
    const on = session.sessionId === selected?.sessionId;
    const label = `${statusIcon(session.status)} ${session.agentId}`;
    if (tabRoom < label.length + 3) { tabs.push({ text: ' …', color: palette.muted }); break; }
    tabRoom -= label.length + 3;
    tabs.push({ text: '  ' }, { text: ` ${label} `, color: on ? '#0d0c11' : statusTone(/** @type {string} */ (session.status)), backgroundColor: on ? palette.prompt : undefined, bold: on });
  }
  const header = frame.header
    ? h(
      Box,
      frame.header >= 2
        ? { height: frame.header, overflow: 'hidden', borderStyle: 'single', borderColor: c(palette.rule), borderTop: false, borderLeft: false, borderRight: false }
        : { height: frame.header, overflow: 'hidden' },
      segLine(h, Text, [{ text: ' silka', color: palette.title, bold: true }, ...(tabs.length ? tabs : [{ text: '   no sessions', color: palette.muted }]), ...(working
        ? [
          { text: `    ${animOn() ? SPINNER[frameTick % SPINNER.length] : '✻'} `, color: palette.gem },
          ...(animOn() ? shimmerSegments(`${working} working`, frameTick, palette.tool, palette.gem) : [{ text: `${working} working`, color: palette.tool }]),
        ]
        : [])], 'head'),
    )
    : null;
  const picker = pickerFor(wizard);
  // Inbox: only one line up, like Antigravity; no closed box.
  const composer = frame.composer
    ? h(
      Box,
      { height: frame.composer, borderStyle: 'single', borderColor: c(palette.rule), borderBottom: false, borderLeft: false, borderRight: false, paddingX: 1, flexDirection: 'column', overflow: 'hidden' },
      mode === 'status'
        ? segLine(h, Text, [{ text: 'Project status · e or esc goes back', color: palette.muted }], 'status')
        : mode === 'review' || mode === 'review-detail'
          ? reviewComposerLine(h, Text, mode, columns - 4)
          : mode === 'review-reject'
            ? h(
              Box,
              { flexDirection: 'column' },
              reviewComposerLine(h, Text, mode, columns - 4),
              segLine(h, Text, [{ text: '› ', color: palette.edge, bold: true }, { text: clip(field, columns - 6), color: palette.ink }, { text: '█', color: palette.edge }], 'rv-reject'),
            )
            : screen ? segLine(h, Text, [{ text: ensembleHint(ensembleView.open, columns - 4), color: palette.muted }], 'ens-hint')
              : renderComposer(h, Box, Text, { mode, draft, field, wizard, agents, columns, selected, query, picker }),
    )
    : null;
  const bannerColor = (/** @type {Record<string, string>} */ ({ red: palette.bad, yellow: palette.run, green: palette.ok }))[(/** @type {string} */ (banner?.color))] || banner?.color;
  const bannerRow = frame.banner
    ? h(Box, { height: frame.banner, overflow: 'hidden', paddingX: 1 }, banner
      ? segLine(h, Text, [{ text: clip(banner.text, columns - 2), color: bannerColor || palette.ink }], 'banner')
      : h(Text, null, ' '))
    : null;
  const footer = frame.footer
    ? h(
      Box,
      { height: frame.footer, overflow: 'hidden', paddingX: 1 },
      segLine(
        h,
        Text,
        mode === 'review' || mode === 'review-detail' || mode === 'review-reject'
          ? reviewFooterKeys(columns - 2)
          : screen ? ensembleFooterKeys(ensembleView.open, columns - 2) : footerKeys(columns - 2),
        'foot',
      ),
    )
    : null;

  return h(
    Box,
    { flexDirection: 'column', height: frame.rows, width: columns, overflow: 'hidden' },
    header,
    panels,
    bannerRow,
    composer,
    footer,
  );
}

/**
 * @param {{ client: UiClient, port: number, agents: string[], models: Record<string, string> }} opts
 * @returns {Promise<void>}
 */
export async function runUi({ client, port, agents, models }) {
  if (!process.stdout.isTTY) throw new Error('silka ui needs an interactive terminal.');
  const options = uiRenderOptions();
  const fullscreen = options.alternateScreen;
  const stopInput = fullscreen ? installInputFix(process.stdin) : () => {};
  if (fullscreen) process.stdout.write(MODIFY_OTHER_KEYS_ON + MOUSE_ON);
  try {
    const instance = render(h(App, { client, port, agents, models }), options);
    await instance.waitUntilExit();
  } finally {
    stopInput();
    if (fullscreen && process.stdout.isTTY) process.stdout.write(MOUSE_OFF + MODIFY_OTHER_KEYS_OFF);
  }
}

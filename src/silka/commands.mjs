import path from 'node:path';
import { formatDuration, isBusy, originLabel, pad, promptPreview, shortId } from './format.mjs';
import { readMeta, readPrompts, rememberSession } from './hub.mjs';
import { clearInterrupt, turnForSession, writeInterrupt } from './interrupt.mjs';
import { appendNote } from './notes.mjs';
import { originLabel as agentName, readOrigins } from './origin.mjs';
import { clearQueue, enqueueMessage, listQueue, setQueuedNow } from './queue.mjs';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--model' || arg === '--workspace' || arg === '--version') {
      const value = argv[i + 1];
      if (!value) throw new Error(`Missing value for ${arg}`);
      flags[arg.slice(2)] = value;
      i += 1;
    } else if (arg.startsWith('--model=')) {
      flags.model = arg.slice('--model='.length);
    } else if (arg.startsWith('--workspace=')) {
      flags.workspace = arg.slice('--workspace='.length);
    } else if (arg.startsWith('--version=')) {
      flags.version = arg.slice('--version='.length);
    } else if (arg === '--now') {
      flags.now = true;
    } else if (arg === '--replace-discarded' || arg === '--reemplazar') {
      flags.replaceDiscarded = true;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

export function matchSession(sessions, id) {
  const exact = sessions.find((session) => session.sessionId === id);
  if (exact) return exact;
  const matches = sessions.filter((session) => session.sessionId.startsWith(id));
  if (matches.length === 1) return matches[0];
  if (matches.length === 0) throw new Error(`No session matches '${id}'.`);
  throw new Error(`ID '${id}' matches ${matches.length} sessions. Use a longer ID.`);
}

export async function listSessionsCommand(client, port) {
  const sessions = await client.listSessions();
  const prompts = readPrompts(port);
  const origins = readOrigins();
  if (!Array.isArray(sessions) || sessions.length === 0) {
    console.log('No sessions.');
    return;
  }
  console.log(`${pad('id', 10)}${pad('agent', 12)}${pad('status', 12)}${pad('elapsed', 10)}${pad('origin', 16)}prompt`);
  for (const session of sessions) {
    const prompt = promptPreview(prompts[session.sessionId] || session.summary || '');
    console.log(
      `${pad(shortId(session.sessionId), 10)}${pad(session.agentId, 12)}${pad(session.status, 12)}${pad(formatDuration(session), 10)}${pad(originLabel(origins[session.sessionId]), 16)}${prompt}`,
    );
  }
}

export async function runSession(client, status, argv) {
  const { positional, flags } = parseArgs(argv);
  const agent = positional[0];
  const prompt = positional.slice(1).join(' ').trim();
  if (!agent || !prompt) {
    throw new Error('Usage: silka run <agent> "<prompt>" [--model m] [--workspace dir]');
  }
  if (!status.agents.includes(agent)) {
    const known = status.agents.length ? status.agents.join(', ') : '(none)';
    throw new Error(`Agent '${agent}' is not configured. Available: ${known}`);
  }
  const workspace = path.resolve(flags.workspace || process.cwd());
  const created = await client.createSession(agent, prompt, workspace, flags.model || undefined);
  const sessionId = created?.sessionId;
  if (!sessionId) throw new Error('The hub did not return a sessionId.');
  rememberSession(status.port, sessionId, { prompt, model: flags.model || '' });
  console.log(sessionId);
}

export function buildSteerPrompt(original, instruction) {
  const base = String(original ?? '').trim();
  const next = String(instruction ?? '').trim();
  return [
    base,
    `NEW USER INSTRUCTION (takes priority): ${next}`,
    'Continue from the current state of the files. Do not redo work that is already correct.',
  ].filter((part, index) => index !== 0 || part).join('\n\n');
}

async function waitUntilSettled(client, sessionId) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const list = await client.listSessions();
    const current = (Array.isArray(list) ? list : []).find((session) => session.sessionId === sessionId);
    if (!current || !isBusy(current.status)) return;
    await sleep(300);
  }
  throw new Error(`Session ${shortId(sessionId)} is still running. No replacement session was opened.`);
}

export async function steerSession(client, _status, argv) {
  return sendMessage(client, argv, { now: true });
}

export async function redirectSession(client, status, session, instruction) {
  const text = String(instruction ?? '').trim();
  if (!text) throw new Error('The instruction is empty.');
  await client.cancelSession(session.sessionId);
  await waitUntilSettled(client, session.sessionId);
  const meta = readMeta(status.port)[session.sessionId] || {};
  const model = meta.model || status.config?.agents?.[session.agentId]?.model || undefined;
  const prompt = buildSteerPrompt(meta.prompt || '', text);
  const workspace = session.workspace || process.cwd();
  const created = await client.createSession(session.agentId, prompt, workspace, model);
  const sessionId = created?.sessionId;
  if (!sessionId) throw new Error('The hub did not return a sessionId.');
  rememberSession(status.port, sessionId, {
    prompt,
    model: model || '',
    steeredFrom: session.sessionId,
  });
  return sessionId;
}

export async function noteSession(client, argv) {
  const { positional } = parseArgs(argv);
  const id = positional[0];
  const text = positional.slice(1).join(' ').trim();
  if (!id || !text) throw new Error('Usage: silka note <id> "<text>"');
  const sessions = await client.listSessions();
  const session = matchSession(Array.isArray(sessions) ? sessions : [], id);
  const note = appendNote({ sessionId: session.sessionId, text });
  console.log(note.id);
}

function rememberInsertion(session, text) {
  const body = String(text ?? '').trim();
  if (!body || !session?.sessionId) return null;
  const agent = agentName(session.agentId || 'agente');
  try {
    return appendNote({
      sessionId: session.sessionId,
      workspace: session.workspace || '',
      kind: 'insertion',
      text: `tú → ${agent} ${shortId(session.sessionId)}: ${body}`,
    });
  } catch {
    return null;
  }
}

/**
 * Queue the message. With `now` during an active turn, write an interrupt
 * for the shim process. Once the turn settles, the message is a regular follow-up.
 */
export function sendToSession(session, { text, author = 'tú', now = false, messageId } = {}) {
  if (!session?.sessionId) throw new Error('No session.');
  if (session.status === 'cancelled') {
    throw new Error(`Session ${shortId(session.sessionId)} was cancelled.`);
  }
  const busy = isBusy(session.status);
  const immediate = Boolean(now) && busy;
  let item;
  if (messageId) {
    item = setQueuedNow(session.sessionId, messageId, immediate);
    if (!item) throw new Error('That message is no longer queued.');
  } else {
    item = enqueueMessage(session.sessionId, { author, text, now: immediate });
  }
  if (!messageId && agentName(author) === 'tú') rememberInsertion(session, item.text);
  let interrupted = false;
  if (immediate) {
    const turnId = turnForSession(session);
    if (turnId) {
      clearInterrupt(turnId);
      writeInterrupt({
        turnId,
        sessionId: session.sessionId,
        messageId: item.id,
        text: item.text,
        author: item.author,
      });
      interrupted = true;
    }
  }
  return { item, interrupted, immediate };
}

export async function sendMessage(client, argv, defaults = {}) {
  const { positional, flags } = parseArgs(argv);
  const id = positional[0];
  const message = positional.slice(1).join(' ').trim();
  const now = Boolean(defaults.now || flags.now);
  if (!id || !message) {
    throw new Error(defaults.now && !flags.now
      ? 'Usage: silka steer <id> "<message>"'
      : 'Usage: silka send <id> "<message>" [--now]');
  }
  const sessions = await client.listSessions();
  const session = matchSession(Array.isArray(sessions) ? sessions : [], id);
  const result = sendToSession(session, { text: message, author: defaults.author || 'tú', now });
  const where = shortId(session.sessionId);
  if (result.interrupted) console.log(`sent immediately ${result.item.id} ${where}`);
  else if (now) console.log(`sent ${result.item.id} ${where}`);
  else console.log(`queued ${result.item.id} ${where}`);
  return result;
}

export async function queueCommand(client, argv) {
  const clear = argv.includes('--clear');
  const positional = argv.filter((arg) => !arg.startsWith('--'));
  const id = positional[0];
  if (!id) throw new Error('Usage: silka queue <id> [--clear]');
  const sessions = await client.listSessions();
  const session = matchSession(Array.isArray(sessions) ? sessions : [], id);
  if (clear) {
    const count = clearQueue(session.sessionId);
    console.log(`queue cleared ${shortId(session.sessionId)} (${count})`);
    return;
  }
  const items = listQueue(session.sessionId);
  if (!items.length) {
    console.log('Queue is empty.');
    return;
  }
  for (const item of items) {
    console.log(`${String(item.id).slice(0, 8)}  ${item.author}  ${item.status}  ${item.text}`);
  }
}

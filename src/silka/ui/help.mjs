/** @returns {string[]} */
function helpLines() {
  return [
    '↑↓        select a session; with empty input, ↑ selects a queued message',
    'enter     queue a message, or open the selected tool call',
    'ctrl+enter  send now: interrupt and resume this conversation',
    'alt+enter   same as ctrl+enter (always available)',
    'queue       ctrl+enter or alt+enter sends the selected message now',
    'esc       clear the selected queued message or the input',
    'ctrl+b    hide the session list and expand the chat',
    'ctrl+e    ensembles: workers, tasks, messages, notes and evidence (read only)',
    '/         search the chat',
    'pgup/dn   page through the chat and stop following new messages',
    'n         new session: agent, optional model, prompt',
    '          in the prompt, enter adds a line and ctrl+s launches',
    'i         reminder: ctrl+enter or alt+enter sends now',
    'm         note for the manager (silka_notes)',
    'e         workspace status: branch, tasks, conflicts and decisions',
    'r         review inbox: a approve, x reject, d discard, enter details',
    'c         cancel with confirmation',
    '?         show this help',
    'q         quit',
    'Session list: ⏳ queued messages, ✉ unread notes, ⚠ file conflicts.',
    '↳ marks a redirected or child session below its parent.',
    'The origin label shows who opened the session.',
    '⚡ sent now. ⏳ queued. Interrupting resumes the agent and uses tokens.',
    'Page Up/Down, Home/End and the mouse wheel scroll the chat. It follows new messages until you scroll up.',
  ];
}

/**
 * @param {import('./paint.mjs').InkH} h @param {import('./paint.mjs').InkComponent} Box
 * @param {import('./paint.mjs').InkComponent} Text
 * @param {{ height: number, columns: number, lines?: string[] }} opts @returns {unknown}
 */
export function renderHelp(h, Box, Text, { height, columns, lines }) {
  const shown = (lines || helpLines()).slice(0, Math.max(1, height - 3));
  return h(
    Box,
    { flexGrow: 1, height, borderStyle: 'single', borderColor: 'gray', paddingX: 1, flexDirection: 'column', overflow: 'hidden' },
    h(Text, { bold: true }, 'Help'),
    ...shown.map((line) => h(Text, { key: line, wrap: 'truncate' }, line.length > columns - 4 ? `${line.slice(0, columns - 5)}…` : line)),
  );
}

import { clip, shortId } from '../format.mjs';
import { segLine } from './paint.mjs';
import { agentColor, palette } from './theme.mjs';

/**
 * @typedef {{ id: string, name?: string, isDefault?: boolean, isRecent?: boolean, free?: boolean, available?: boolean }} PickerItem
 */
/**
 * @typedef {{ items: PickerItem[], total?: number, loading?: boolean, error?: string }} PickerData
 */
/**
 * @typedef {{ step?: string, index: number, agent: string, mIndex?: number, model?: string, prompt?: string, chosen?: string, confirmTyped?: boolean }} WizardState
 */

/** Number of visible model rows, excluding two header rows. */
export const PICKER_ROWS = 7;

/**
 * @param {import('./paint.mjs').InkH} h
 * @param {import('./paint.mjs').InkComponent} Text
 * @param {string} text
 * @param {number} width
 * @param {string} [key]
 * @returns {unknown}
 */
function hintLine(h, Text, text, width, key = 'hint') {
  return segLine(h, Text, [{ text: clip(text, width), color: palette.muted }], key);
}

/**
 * @param {import('./paint.mjs').InkH} h
 * @param {import('./paint.mjs').InkComponent} Text
 * @param {string} text
 * @param {number} width
 * @param {string} [color]
 * @param {string} [key]
 * @returns {unknown}
 */
function promptLine(h, Text, text, width, color = palette.edge, key = 'in') {
  return segLine(h, Text, [{ text: '› ', color, bold: true }, { text: clip(`${text}`, width - 3), color: palette.ink }, { text: '█', color: palette.edge }], key);
}

/**
 * Picker viewport around the selected row.
 * @template T
 * @param {T[]} items
 * @param {number} index
 * @param {number} [rows]
 * @returns {{ start: number, at: number, items: T[] }}
 */
export function pickerWindow(items, index, rows = PICKER_ROWS) {
  const at = Math.min(Math.max(0, index), Math.max(0, items.length - 1));
  const start = Math.min(Math.max(0, at - Math.floor(rows / 2)), Math.max(0, items.length - rows));
  return { start, at, items: items.slice(start, start + rows) };
}

/**
 * @param {import('./paint.mjs').InkH} h
 * @param {import('./paint.mjs').InkComponent} Box
 * @param {import('./paint.mjs').InkComponent} Text
 * @param {{ mode: string, draft: string, field: string, wizard?: WizardState | null, agents: string[], columns: number, selected?: import('./workspace-worker.mjs').UiSession | null, query: string, picker?: PickerData | null }} opts
 * @returns {unknown}
 */
export function renderComposer(h, Box, Text, {
  mode, draft, field, wizard, agents, columns, selected, query, picker,
}) {
  const width = Math.max(10, columns - 4);
  if (mode === 'help') return hintLine(h, Text, 'Help open · esc closes', width);
  if (mode === 'confirm') {
    return h(
      Box,
      { flexDirection: 'column' },
      segLine(h, Text, [{ text: 'Cancel ', color: palette.bad, bold: true }, { text: selected ? shortId(selected.sessionId) : '', color: palette.ink }, { text: '?', color: palette.bad, bold: true }], 'q'),
      hintLine(h, Text, 's confirms · any other key goes back', width),
    );
  }
  if (mode === 'steer' || mode === 'note') {
    const label = mode === 'steer' ? 'Redirect' : 'Note for the manager (Claude sees it during review)';
    return h(Box, { flexDirection: 'column' }, hintLine(h, Text, `${label} · enter saves · esc cancels`, width), promptLine(h, Text, field, width));
  }
  if (mode === 'search') {
    return h(Box, { flexDirection: 'column' }, hintLine(h, Text, 'Search chat · enter or esc closes', width), promptLine(h, Text, `/${query}`, width));
  }
  if (wizard?.step === 'agent') {
    return h(
      Box,
      { flexDirection: 'column' },
      hintLine(h, Text, 'New session · choose an agent · ↑↓ selects · enter continues · esc cancels', width),
      ...agents.map((agent, index) => {
        const on = index === wizard.index;
        return segLine(h, Text, [
          { text: on ? '▸ ' : '  ', color: palette.edge },
          { text: agent, color: agentColor(agent), bold: on, dim: !on },
        ], agent);
      }),
    );
  }
  if (wizard?.step === 'model') {
    const items = picker?.items || [];
    const view = pickerWindow(items, wizard.mIndex || 0);
    const status = picker?.loading ? '  loading catalog…' : picker?.error ? `  ! ${picker.error}` : `  ${items.length} of ${picker?.total ?? items.length}`;
    const rows = view.items.map((m, i) => {
      const on = view.start + i === view.at;
      const tags = /** @type {import('./paint.mjs').Seg[]} */ ([
        m.isDefault ? { text: ' ★ default', color: palette.run } : null,
        !m.isDefault && m.isRecent ? { text: ' · recent', color: palette.muted } : null,
        m.free ? { text: ' · free', color: palette.ok } : null,
        m.available === false ? { text: ' ✗ unavailable for your account', color: palette.bad } : null,
      ].filter(Boolean));
      return segLine(h, Text, [
        { text: on ? '▸ ' : '  ', color: palette.edge },
        { text: clip(m.id, 40).padEnd(Math.min(40, Math.max(28, m.id.length + 2))), color: m.available === false ? palette.rule : on ? palette.ink : palette.steelDim, bold: on },
        { text: m.name && m.name !== m.id ? clip(m.name, 28) : '', color: on ? palette.steelDim : palette.rule },
        ...tags,
      ], m.id);
    });
    const typed = String(wizard.model || '').trim();
    const extra = wizard.confirmTyped
      ? [segLine(h, Text, [{ text: `'${typed}' is not in the catalog. Press enter again to use it.`, color: palette.run }], 'warn')]
      : !items.length && typed
        ? [hintLine(h, Text, `  No matches. Enter uses '${typed}' as typed.`, width, 'none')]
        : [];
    return h(
      Box,
      { flexDirection: 'column' },
      segLine(h, Text, [
        { text: 'Model for ', color: palette.muted },
        { text: wizard.agent, color: agentColor(wizard.agent), bold: true },
        { text: status, color: picker?.error ? palette.bad : palette.muted },
        { text: items.length ? `  ·  ${Math.min((wizard.mIndex || 0) + 1, items.length)}/${items.length}` : '', color: palette.steelDim },
      ], 'h'),
      promptLine(h, Text, wizard.model || '', width, agentColor(wizard.agent)),
      ...extra,
      ...rows,
      hintLine(h, Text, 'type to search · ↑↓ · enter selects · ctrl+d makes default · esc goes back', width, 'pk'),
    );
  }
  if (wizard?.step === 'prompt') {
    const promptLines = (wizard.prompt || '').split('\n');
    const shown = promptLines.slice(-3);
    return h(
      Box,
      { flexDirection: 'column' },
      segLine(h, Text, [
        { text: 'Task for ', color: palette.muted },
        { text: wizard.agent, color: agentColor(wizard.agent), bold: true },
        { text: wizard.chosen ? `  ·  ${wizard.chosen}` : '  ·  default model', color: palette.steelDim },
        { text: '  ·  enter adds a line · ctrl+s launches · esc goes back', color: palette.rule },
      ], 'h'),
      ...shown.map((line, index) => (index === shown.length - 1
        ? promptLine(h, Text, line, width, agentColor(wizard.agent), `p${index}`)
        : segLine(h, Text, [{ text: '  ' }, { text: clip(line, width - 2), color: palette.ink }], `p${index}`))),
    );
  }
  const to = selected ? selected.agentId : '';
  return h(
    Box,
    { flexDirection: 'column' },
    promptLine(h, Text, draft || '', width, to ? agentColor(to) : palette.edge),
    hintLine(h, Text, draft
      ? 'enter queues · ctrl+enter or alt+enter sends now · esc clears'
      : (to ? `message ${to}  ·  ↑ queued messages` : 'n starts a session'), width),
  );
}

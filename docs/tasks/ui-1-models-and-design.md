Task: TUI Silka, UI/UX. round Two fronts: (A) catalogue of real models by supplier, (B) visual design, color and animation at the level of Claude Code and Antigravity CLI.

Context: TUI is in `src/silka/ui.mjs` + `src/silka/ui/` (Ink 8, alternate screen). Read the current code and `README.md` before changing anything.

## A. Model catalogue (today the model is handwritten: that is the worst of the UX)

Real sources (already verified on this machine):
- Cursor: `cursor-agent --list-models`, `id - Nombre` lines. Mark the `(default)` / `(current)`.
- OpenCode: `opencode models`, about 400 lines `proveedor/modelo`. Add them by supplier and mark the free ones (`free` / `:free` on the id).
- Codex: has no list command. `~/.codex/models_cache.json` (`models[].slug`, `display_name`, `description`). OJO: ahí aparece `gpt-6.2-sol`It does not work with a ChatGPT account. Inspect the cache fields in case any of them indicate availability. In addition, when a session fails with "model is not supported" / "does not exist," it keeps that model as "not available with your account" and shows it as such (attenuated, at the end).

Deliverables:
1. `src/silka/models.mjs`:
   - standard catalogue `{agent, id, name, provider, free, default, available, note}`;
   - `~/.config/silka/models.json` cache with 6 h TTL;
   - background soda that never blocks the TUI;
   - tolerates that a CLI fails or fails (returns empty list with motive).
2. `silka models [agente] [--refresh] [--json]`.
3. Model selector in the TUI:
   - in the `n` flow: agent → model → prompt;
   - diffuse search while writing and groups per supplier;
   - above: the default and recent model;
   - marcas: ★ por defecto, gratis, ✗ no disponible;
   - Arrows and Enter to choose, Esc to return;
   - a hand-written model not in the catalogue requests confirmation.
4. Default model per agent:
   - `silka models default <agente> <modelo>` escribe `agents.<x>.model` en `agent-rack.config.json`;
   - The selector also offers "use as default."
5. Recent models are stored in `~/.config/silka/recent-models.json`.

## B. Visual design (apply these rules; do not make "more beautiful" generic)

References: the CLI of Antigravity (the pixel art logo with degraded, a single line separating, `●` color cartoons for each tool, "Thought for 2s, 852 tokens," "(ctrl + or to expand)") and the animations of Claude Code (spinner with rotating verbs, time passed and tokens and text with glow in the active state).

Diagnosis of the current TUI, which must be broken:
- All are boxes with edge (`┌─┐` in list, chat and entry): dashboard chrome without hierarchy.
- Everything is at the same intensity, without a focal point.
- Casi sin color.
- Same treatment for author, tool and state.
- No animation.

Reglas:
1. **Una firma.** The Silka logo, two axes crossed with a ring (see `docs/assets/logo.png`), in block or pixel art (`▀▄█▌▐`, with black `#1C1B1F` → violet `#5B2A9E` .htm `#8B5CF6` degrade).
   - It goes large on the start / empty state screen and small (2-3 lines) on the header, with "silka," version, hub and model, as Antigravity.
   - It's the only ornamental thing; everything else is sober.
2. **Point focal point. ** The selected agent's chat is the main: it is in full brightness. The list of sessions is reduced (dim) except the selected row.
3. **Menos cajas.**
   - Remove the edges from the list and chat. Break them with a fine vertical line or with space.
   - Use a horizontal line under the header, like Antigravity.
   - The inbox can have only one top line and the `›` prompt.
4. **Ritm.** The tools are attached to your message (without empty line) and there is an empty line between shifts. The rhythm is irregular on purpose.
5. **Roles distintos.**
   - Autor con color fijo por harness: claude coral `#D97757`, codex verde `#10A37F`, cursor azul `#3B82F6`, amber opencode `#F59E0B`Your black white.
   - Tool as in Antigravity: `●` color according to state (yellow running, green ok, red error), the name in bold of the agent color, the arguments attenuated and "(enter to expand)."
   - Collapsed reason: `▸ Pensó 4s · 812 tokens` if the agent reports it.
   - Status and metadata in dim, never in the same color as the content.
6. **Movement orchestration.** Only in the active agent, below the chat, as Claude Code:
   - a spinner (`✻ ✶ ✳ ✢ ·` or braille) with a verb that breaks every few seconds ("Forging...," "Staying...": the theme is axe and wood, not generic verbs), plus the time spent and the current tool;
   - a shimmer that runs through the verb.
   - Nothing else is encouraged.
   - Tope de unos 10 fps.
   - `SILKA_NO_ANIM=1` o `NO_COLOR` lo apagan.
7. **Color with back.** Truecolor if `COLORTERM=truecolor`, if not 256 colors and if not 16. `NO_COLOR` Shock. All the color comes out of a single `src/silka/ui/theme.mjs` theme module; no loose colors by the code.
8. **Text with personality and specific.**
   - Empty states like "Nothing in the workshop. `n` to put someone to work." Instead of "No sessions."
   - The mistakes say what to do.
   - Spanish consistent.
9. **No rompas nada.**
   - Alternate screen, alto exacto, scroll interno, Enter/Ctrl+Enter/Alt+Enter, ↑/Esc, `n` `c` `m` `e` `?` `q`, Ctrl+B y PgUp/PgDn siguen funcionando.
   - At 100 columns and 80 everything looks good: the big logo is hidden if it doesn't fit.

## Working rules
- The 8987 hub can be alive and a session of yours runs inside. Don't turn it off, don't reboot it, or kill no processes.
- Do not touch external configs except `agent-rack.config.json` from `silka models default` (and only in the test, returning it to how it was).
- No dejes procesos vivos tuyos al terminar.
- Tests con `node:test`:
  - Parseus of the three sources (with fixtures), cache and TTL, not available;
  - diffuse search;
  - degradado y respaldo de color (truecolor, 256, 16, `NO_COLOR`);
  - that the layout does not pass from the rows to 80x24 and 120x35.
  `npm test` debe pasar completo.
- Verify the TUI with `node-pty` (is in node _ modules), removing the `CI` variable:
  - captura pantallas en texto a 120x35 y 80x24;
  - go through the flow `n` → agent → model (with search) → prompt;
  - save 2 or 3 catches in `docs/assets/tui-*.txt` for review.

When you finish it responds in 10 lines or less: files, how many models each agent sees, what you tried and what didn't left.

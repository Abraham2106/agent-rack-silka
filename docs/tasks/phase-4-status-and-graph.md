Task: Phase 4 of Silka, the differentiator. A shared and verifiable state of the project, for no agent to work on old assumptions. Graphify enters as an optional context provider.

Guide idea: the models are going to better understand the code, but someone has to know what changed, WHEN, WHO changed it and if the conclusions of each agent remain valid. That's state and coordination, not intelligence. Silka must work perfect without Graphify and improve with it.

Contexto (ya hecho):
- `src/silka/`: hub, TUI, steer, notas, `bridge.mjs` (proxy MCP al hub; agrega `silka_notes`), `connect.mjs` y `origin.mjs` (`~/.config/silka/sessions.json` con from/depth).
- `shims/agent-shim.mjs` It's the way you go through ALL session: Claude Code via bridge, TUI, `silka run` y `scripts/delegate.mjs`. You know the cwd (workspace) and the prompt, and you can put the context before you.
- Codex runs as passthurgh in the shim (stdout JSONL that agent-rack parsea).

Alcance: `src/silka/`, `shims/agent-shim.mjs`, `scripts/setup.mjs`, `.gitignore`, README.md y `skills/delegate/SKILL.md`.

Deliverables:
1. State shared by workspace, in `<workspace>/.silka/` (adds `.silka/` to the .gitignore of the repo).
   - `tasks.json`: for each session, agent, origin, branch, commit base (HEAD at start), start, end, status, files played and short summary.
   - Taken files: difference between `git status --porcelain`'s snapshot plus hashes at the start and end of the shift. If two agents work at the same time on the same tree, remove them as best as possible and mark ambiguity.
   - `decisions.jsonl`: decisions with author, date, session and text.
2. When starting each shift, the shim preplaces a compact block (15 lines maximum) "Project status (silka)" to the prompt with:
   - branch and HEAD;
   - what changed other agents since the last time this session worked (or in the last 2 hours): agent, files and summary of a line;
   - ongoing tasks with their files;
   - the last 3 decisions.
   If the workspace is not a git repo, the block is minimal. No whole file flashing: it has to cost a few tokens.
3. Conflicts. If two ongoing tasks touch the same file, the TUI marks it and creates an automatic note for the manager.
4. New MCP tools on the bridge:
   - `silka_state({workspace})`: el mismo resumen compacto;
   - `silka_changes({workspace, since?})`;
   - `silka_decide({workspace, text})`;
   - `silka_decisions({workspace, limit})`.
   Documentales en `skills/delegate/SKILL.md`.
5. TUI: a "State" view (`e` key) with branch, HEAD, tasks, files touched, conflicts and decisions. It is legible and consistent with the rest.
6. Graphify (opcional).
   - Check the official package first: PyPI `graphifyy` / repo `graphify-labs/graphify`. Check your README before using it.
   - If Python is available, install it with `pip install --user`.
   - Add `silka graph build|status [workspace]`, which generates the graph with its CLI within the workspace, and `silka connect <harness> --with-graph` which also records MCP's Graphify in that Harness.
   - If the graph exists, the status block adds a line that says where it is and what tools to use.
   - If Graphify is not installed, everything works the same and `silka graph status` clearly says so.
7. Phase 3 arrangements:
   a. Profundidad. Codex no pasa `SILKA_DEPTH` a sus servidores MCP, so the sessions that Codex lance is left with depth 0. Check if `codex mcp` allows you to resend environment variables (e.g. a key `env_vars` en `~/.codex/config.toml`) y si cursor/opencode If not, the bridge unfaithful to the father: the running session of the same agent and workspace. `parentSessionId` y `depth = depth del padre + 1` en `sessions.json`and nests in the TUI.
   b. Tokens. El summary de Codex incluye el JSON crudo de sus `mcp_tool_call` In the shim, it filters the stdout of Codex: items other than the final message are going to stderr as legible steps (`→ mcp agent-rack.opencode_run`, `→ $ cmd`), and to stdout only what is necessary for agent-rack obtenga el texto final.
8. README: "Shared State" and "Graphify (optional)" sections.

Try it (you cut it):
- IMPORTANT: the 8987 Hub is alive and your session runs inside it. Don't turn it off, don't restart it or kill no processes.
- In `sandbox/` (`git init` if necessary), it launches two opencode sessions, one after the other, that edit different files. The second should receive the state block with the change of the first one; check it on the log of the shim. Then two at a time on the same file: the conflict must appear in the TUI and the note.
- `silka_decide` + `silka_state` via a MCP client against `silka bridge`.
- Codex throwing opencode through the bridge: it is left with parentSessionId and depth 1, and the Codex summary is short.
- `silka graph status` with and without Graphify.
- `node --check` in all and `npm run smoke` (all three agents must pass).

When you finish it responds in 12 lines or less: files, what you tested, what worked and what didn't, what you installed and any external config you modified.

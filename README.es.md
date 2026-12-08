<p align="center">
  <a href="https://github.com/Abraham2106/agent-rack-silka">
    <img src="docs/assets/logo-silka.png" alt="Silka: una sesión de proyecto entre herramientas y un worktree Git por tarea" width="100%" />
  </a>
</p>

<h1 align="center">Silka</h1>

<p align="center"><a href="README.md">English</a> · Español</p>

<p align="center"><strong>Delegá el trabajo. Retomá la sesión. Revisá qué cambió.</strong></p>

<p align="center">
  Un coordinador local para agentes de código. Armado sobre <a href="https://github.com/lakpriya1s/agent-rack">agent-rack</a>.
</p>

<p align="center">Funciona en Windows, macOS y <a href="#instalación">Linux</a>.</p>

<p align="center">
  <a href="#instalación">Empezar</a> ·
  <a href="#compartir-una-sesión-de-proyecto-entre-clientes">Compartir un proyecto</a> ·
  <a href="#tui-silka">Ver la terminal</a> ·
  <a href="#pruebas">Correr las pruebas</a>
</p>

## Un proyecto, varias sesiones

Imaginá que abrís un proyecto desde Claude Code. Otro cliente autorizado en esa computadora encuentra la sesión en Silka y delega dos tareas: una para la API y otra para la web. Ambas parten del mismo commit, cada una trabaja en su propia rama y el checkout que tenías abierto sigue intacto.

```mermaid
flowchart LR
    A["Claude Code abre el proyecto"] --> B["Silka fija el commit base"]
    C["Otro cliente encuentra la sesión"] --> B
    B --> D["Tarea API · worktree propio"]
    B --> E["Tarea web · worktree propio"]
    D --> F["Estado, archivos y pruebas reportadas"]
    E --> F
```

| Si querés… | Usá… |
|---|---|
| Dar un encargo y seguir con lo tuyo | El [puente de agentes](#puente-entre-agentes) para Claude Code, Codex, OpenCode o Cursor. |
| Encontrar un proyecto que ya abrió otro cliente y retomar su trabajo | El [conector local de proyectos](#compartir-una-sesión-de-proyecto-entre-clientes). Reenviar el mismo encargo con la misma clave no crea otra sesión. |
| Ver quién está trabajando, qué está en cola y dónde quedó cada conversación | La [terminal interactiva de Silka](#tui-silka). |
| Pasar reglas de arranque, verificación o entorno a un worktree | La [receta del workspace](#receta-del-workspace-silkajson). |

**Dos puentes, dos alcances.** El puente general conecta varios CLIs. En las sesiones de proyecto compartidas, un cliente como Claude Code abre y coordina; el trabajador que edita es Codex con sandbox. Un cliente como Dot requiere acceso a ese equipo y su propio conector configurado. Silka no publica el hub ni instala una conexión en la nube por sí sola.

## Instalación

Requisitos: **Node.js** (recomendado 22) y al menos un CLI de la tabla. Si vas a usar Claude como coordinador, instalá también [Claude Code](https://claude.com/claude-code).

| Agente | Instalar | Login |
|---|---|---|
| Codex | `npm i -g @openai/codex` | `codex login` |
| OpenCode | `npm i -g opencode-ai` | `opencode auth login` |
| Cursor | [cursor.com/cli](https://cursor.com/cli) | `cursor-agent login` |

```bash
git clone https://github.com/Abraham2106/agent-rack-silka.git
cd agent-rack-silka
npm run setup
```

En Linux, instalá primero Python 3, Make y un compilador C/C++ (en Debian/Ubuntu: `python3` y `build-essential`). El setup compila `node-pty` solo si no se puede cargar. Para un checkout limpio de CI sin CLI de agentes, corré `npm ci` y luego `npm run setup:native` antes de arrancar el hub.

El setup instala dependencias si faltan, detecta los CLIs y genera la configuración local. Si usás Claude Code, reinicialo después del setup. Para abrir la terminal de Silka:

```bash
npm run silka -- ui
```

Para verificar sin inferencia, empezá por las [pruebas locales](#pruebas). `npm run smoke` es distinto: le pide a cada agente configurado que cree un archivo en `sandbox/` y muestra el resultado.

### Opciones del setup

```bash
npm run setup -- --workspace ~/code --workspace ~/work   # dónde pueden trabajar los agentes (defecto: carpeta padre del repo)
npm run setup -- --codex-model gpt-5.1-codex             # modelo de Codex (defecto: el de ~/.codex/config.toml)
npm run setup -- --opencode-model openrouter/qwen/qwen3-coder
npm run setup -- --policy read-only                      # read-only | workspace-write (defecto) | danger-full-access
npm run setup -- --scope project                         # user (defecto) | project | local
npm run setup -- --no-register --no-skill
npm run setup -- --no-bridge          # MCP stdio directo, sin puente
npm run setup -- --connect all        # puente en Claude, Codex, Cursor y OpenCode
```

El setup es idempotente: vuelve a correrlo cuando instales otro agente o quieras cambiar algo.
Conserva las carpetas y modelos que no pases por flag.

## Uso desde Claude

Podés pedir algo como esto: «Delegá a Codex la paginación de `/users`. No cambiés el contrato; corré las pruebas de integración y contame qué archivos tocaste». El skill `delegar` le enseña a Claude cuándo delegar y cómo acotar el encargo.

| Herramienta | Qué hace |
|---|---|
| `codex_run` · `opencode_run` · `cursor_run` | Corre la tarea y espera a que termine. Parámetros: `prompt`, `workspace`, `timeoutSeconds`, `model`. |
| `agent_session_create` | Lanza en segundo plano y devuelve un `sessionId` al instante (hasta 5 en paralelo). |
| `agent_session_status` · `agent_session_logs` | Estado, y las últimas líneas del log (`tail`) solo si algo falla. |
| `agent_session_send` | Seguimiento en la misma conversación, por ejemplo "corre los tests y confirma". |
| `agent_review` | Revisión de solo lectura que devuelve `verdict` y `findings`, para que un agente revise a otro. |

Un buen prompt de delegación tiene cuatro cosas: **tarea, alcance, entrega y prueba**.

Para ver los agentes en vivo desde otra terminal: `npx agent-rack watch`.

## Delegación abstracta desde otro cliente

El puente restringido recibe tareas por alias y rol, sin publicar el hub ni ofrecer acceso a
transcripts, ejecución arbitraria, Shell o herramientas de mezcla. Reutiliza las sesiones de
agent-rack y la selección de modelos de `.silka/routing.json`. El puente normal no cambia. Está pensado para cualquier proyecto registrado.

1. Configurá Silka como siempre en el equipo que ejecuta los agentes. Conservá el hub en loopback.
2. Creá un archivo **local**, fuera de Git, por cliente. Por ejemplo:
   `{"workspaces":{"api":"C:/proyectos/api","web":"C:/proyectos/web"}}`. Cada raíz debe existir y estar autorizada
   en `allowedWorkspaces` del hub. No pongás claves en ese archivo.
3. En el cliente que puede lanzar procesos en ese equipo, registrá un MCP **stdio** con comando
   `node` y argumentos `["/ruta/a/silka/src/silka/cli.mjs","delegation-mcp","/ruta/al/archivo-local.json"]`.
   Ejecutalo con tu cuenta local o a través de un host conectado y autenticado. No publica
   un MCP remoto ni instala un conector de ChatGPT en la nube.

| Herramienta | Entrada | Resultado |
|---|---|---|
| `silka_delegate` | `workspace` o `projectSessionId` (opcional), `role` (`plan`, `implement`, `review`), `task`, `access`, `acceptance`, `idempotencyKey` | ID completo, estado y agente elegido. |
| `silka_delegation_status` | `sessionId`, `projectSessionId` (opcional) | Estado, turno y, en estados terminales, resumen, archivos, pruebas y bloqueos reportados por el agente. No es verificación independiente. `result` solo aparece en estados terminales: `result.structured` es `true` solo si el agente devolvió JSON con `summary`, `files`, `tests` y `blockers` (`false` = el summary es prosa o error del agente, no evidencia estructurada) y `changes` (solo tareas de proyecto) se lee de Git. Si el CLI terminó con error (`exit≠0`), el estado es `failed` y el result no se parsea como éxito. |
| `silka_delegation_send` | `sessionId`, `projectSessionId` (opcional), `text` | Continúa la misma conversación cuando el turno anterior terminó. |

Para una tarea repetida tras una desconexión, reenviá **la misma clave y la misma entrada**.
Si cambian los datos, Silka rechaza la clave; si el hub no confirmó el primer lanzamiento,
devuelve `E_LAUNCH_UNKNOWN` y no lo repite. El registro compartido de lanzamientos hace que
el mismo encargo y la misma clave desde otro conector devuelva la misma sesión, espejada en
su registro local, sin relanzar nada. `E_NOT_SENT` (nunca llegó al hub) sí permite reintentar
la misma clave; conocer un `sessionId` ajeno no lo adopta: sigue haciendo falta una entrada
propia o la ruta de proyecto. La clave actúa como una capacidad dentro del mismo root (quien
conoce clave y encargo puede espejar la sesión en su registro); no uses claves triviales fuera
de ensayos. Antes de usar otra clave verificá en el hub si
el intento original arrancó. El registro local conserva la relación clave/sesión, no el prompt.
Reabrir el cliente no mata la sesión. Si el hub la pierde o la expira, el estado es `unavailable`;
el conector no reconstruye conversaciones ni cambia de agente automáticamente.

La primera versión solo admite configuraciones de Codex elegibles por la forma del comando (ver abajo).
`review` exige `read-only`; `workspace-write` debe pedirse explícitamente y no puede superar
la política del hub. Para escribir con una delegación directa, registrá un worktree dedicado: el conector usa la raíz que registraste. Si delegás dentro de una sesión de proyecto, Silka crea el worktree por tarea. Si el rol apunta a un agente sin sandbox, el conector prueba Codex o rechaza la solicitud. No ejecuta mezcla, push ni apertura de PR automáticamente. El proceso MCP es local
y los clientes que comparten el mismo archivo local comparten las sesiones del conector:
usá un archivo separado por cliente. El aislamiento no reemplaza la confianza en el CLI
instalado ni en la política de red y acceso a archivos del equipo.

El diseño aplica tres criterios de [P-Stack de Lauren Tan](https://github.com/cursor/plugins/blob/main/pstack/skills/poteto-mode/SKILL.md): el encargo incluye un criterio comprobable, los detalles voluminosos quedan en la sesión y repetir una petición no repite el trabajo. La prueba cruza el transporte real; el resumen del agente no sustituye una prueba independiente.

Para verificar el transporte sin un modelo ni tocar el hub activo:
`node scripts/e2e-delegation.mjs`. Arranca agent-rack real en loopback con un CLI sintético.

### Compartir una sesión de proyecto entre clientes

Claude Code y otro cliente conectado a la misma computadora pueden trabajar sobre un proyecto de Silka sin compartir el chat. Registrá la misma raíz Git en el archivo local de cada conector; los alias pueden ser distintos. La raíz debe estar en `allowedWorkspaces` del hub.

Por ejemplo, guardá esto **fuera de Git** como `C:/tools/config/silka-claude.json`:

```json
{"workspaces":{"demo":"C:/proyectos/demo"}}
```

Desde la carpeta del proyecto, registrá el conector para ese checkout. Este servidor complementa al puente general y tiene su propio nombre:

```bash
claude mcp add --transport stdio --scope local silka-proyectos -- node "C:/tools/silka/src/silka/cli.mjs" delegation-mcp "C:/tools/config/silka-claude.json"
```

Ajustá las rutas a tu equipo y abrí Claude Code. Podés revisar la conexión con `/mcp`. Mirá la [guía de configuración MCP de Claude Code](https://code.claude.com/docs/en/mcp) si usás otro alcance.

1. En Claude Code pedí: «Abrí Proyecto demo en Silka». La llamada sería
   `silka_project_open({workspace:"demo", name:"Proyecto demo"})`.
   Levanta el hub si hace falta, registra el cliente MCP como origen y fija el commit actual.
   Si el cliente ya conoce el ID de su sesión, puede pasar `sourceSessionId` para distinguir dos
   sesiones del mismo origen y nombre. Reabrir con la misma identidad conserva el commit inicial.
2. En Dot, con acceso a la computadora y el conector configurado, buscá
   `silka_project_find({name:"Proyecto demo"})`. Los nombres no son IDs:
   si hay varios resultados, elegí el correcto por origen y commit. Un cliente no puede
   descubrir ni consultar una sesión cuyo checkout no tenga autorizado.
3. Pasá el `projectSessionId` a `silka_delegate` en vez de pasar el alias de workspace.
   Cada tarea sale del commit fijado a un worktree y una rama propios. No copia archivos sin
   versionar ni corre automáticamente el setup del repo. El checkout abierto en Claude Code
   puede seguir cambiando sin contaminar la base. La creación usa los metadatos Git compartidos.
   `silka_delegate({projectSessionId:"<id>", role:"implement", task:"...", access:"workspace-write", acceptance:"...", idempotencyKey:"..."})`.
4. `silka_project_status({projectSessionId})` lista las tareas de la sesión.
   Para consultar o continuar una tarea desde otro cliente autorizado, incluí tanto
   `projectSessionId` como `sessionId` en `silka_delegation_status` o `silka_delegation_send`.
   Al cerrar, el estado incluye el resumen del agente y la rama, archivos y conteo de cambios
   leídos de Git. `added`/`removed` cuentan líneas de archivos trackeados contra la base fijada
   (`git diff --numstat`); los archivos nuevos no trackeados aparecen en `files`/`fileCount` sin
   sumar líneas. Conservá el worktree mientras quieras inspeccionar el diff o continuar el trabajo.

El conector sigue limitado a trabajadores Codex con una configuración elegible verificada por la forma del comando; el modo llega en `argv` (y en `resume` como `-c sandbox_mode`), probado con el CLI sintético; el enforcement lo realiza Codex y Silka no lo atestigua. Claude Code coordina y Codex ejecuta cada tarea en su worktree.
El flujo no publica el hub, no mezcla ramas y no abre PRs por su cuenta. Las pruebas no
dan por conectado un cliente de Dot en la nube: prueban el transporte local que usaría
desde una computadora adjunta.

### Dejá que tu agente configure Silka + Persistent Runs + Dot

**Una vez por proyecto:** decile a tu agente de código **dónde publica Silka** y a Dot **dónde escucha**. Usá el mismo PR abierto de GitHub para ambos. Puede ser un PR dedicado a avisos, separado del PR del código, y se reutiliza para varias corridas. Conectar el MCP local no activa la escucha de Dot.

Pegale esto al agente de código que ya trabaja en tu proyecto:

```text
Configurá Silka, Persistent Runs y los avisos a Dot para este proyecto. Hacé el setup en vez de mandarme un tutorial.

1. Detectá la raíz Git actual y la versión de Silka que usa tu MCP. Reutilizá el hub, el workspace autorizado y la sesión de proyecto existentes. Revisá el CLI instalado y su catálogo MCP antes de configurar nada. Preservá los cambios locales.
2. Habilitá Persistent Runs en el perfil privado del conector. Verificá que la misma corrida y su bandeja sobrevivan a una reconexión. Guardá vos los IDs y cursores; no me pidas copiarlos.
3. Usá el PR de avisos ya elegido para este proyecto. Si no hay uno, pedime owner/repo#PR una sola vez. Configurá ese destino en el perfil privado de Silka y reutilizá o iniciá un único observador local para ese destino. No abras un PR por tarea. No guardés secretos en Git.
4. Seguí la sesión y el turno exactos con el conector compatible. Si OpenCode ya tiene una sesión abierta, vinculá su mensaje de usuario exacto; no la sustituyás por otro agente. Si el harness no puede identificar el turno, decime qué falta en vez de adivinar. Solo Silka publica el marcador del evento, no el texto de la tarea ni el recibo. Verificá la recuperación al reconectar; no emitas un aviso de prueba sin mi permiso.
5. Decime qué quedó conectado, qué verificaste y si todavía tengo que activar la escucha de Dot. No digás que podés activarla desde esta sesión de código.
```

Si la escucha no está activa, decile **una vez a Dot**: «Escuchá los avisos de Silka en `owner/repo#PR` y dejá la escucha activa para las próximas corridas». Usá el mismo PR. Cuando Dot confirme, la frase de uso diario va **solo al agente de código**: «Hacé esta tarea y avisale a Dot cuando termine el turno». Silka lleva el control de cada aviso; que el turno termine no demuestra que el trabajo pasó las verificaciones.

El observador local debe estar corriendo para publicar; la escucha de Dot no lo arranca. Para el setup manual y los turnos compatibles, consultá el [seguimiento recuperable](docs/adr/ADR-07-recoverable-run-followup.md#setup).

## Tres modos

### Claude manager

Claude Code tiene el MCP `agent-rack` apuntando a `silka bridge`. Pides una delegación y la sesión corre en el hub compartido:

```text
delega a OpenCode, en este repo: responde solo ok
```

### TUI

Otra terminal maneja las mismas sesiones y muestra quién las lanzó:

```bash
npm run silka -- ui
```

### Puente entre agentes

Codex, Cursor y OpenCode pueden usar el mismo hub. Un agente lanza a otro y el TUI anida la sesión hija bajo quien la abrió. `SILKA_MAX_DEPTH` (por defecto 1, SEC-15) corta la cadena: un agente que Silka lanzó no lanza otros. Con 2, el agente de primer nivel puede delegar una vez y el hijo ya no.

```bash
npm run silka -- connect all
npm run silka -- disconnect codex
```

`connect claude` reemplaza el registro stdio suelto de agent-rack. El setup lo hace solo; `--no-bridge` lo omite y `--connect all` registra los cuatro.

## TUI (silka)

`silka` arranca el hub SSE de agent-rack y maneja varias sesiones desde la terminal.

```bash
npm run silka -- hub
npm run silka -- ls
npm run silka -- run opencode "responde solo: ok" --model opencode/hy4-flash-free --workspace .
npm run silka -- send <id> "responde solo: dos"
npm run silka -- send <id> "no toques README.md" --now
npm run silka -- steer <id> "no toques README.md"
npm run silka -- note <id> "revisa el diff antes de aceptar"
npm run silka -- ui
npm run silka -- mcp
npm run silka -- bridge
npm run silka -- connect codex
```

`hub` usa `agent-rack.config.json` y escucha en `http://127.0.0.1:8987/sse` (o el `port` de la config). Si ya hay un hub con token y pid válidos, lo dice y sale sin error.

`send` encola. `send --now` (y `steer`, que es el mismo comando) interrumpe el turno y retoma la misma conversación: el agente suelta la herramienta en curso, como máximo a los 10 s, y recibe tu mensaje junto con lo que ya estaba en cola. `note` guarda una nota en `~/.config/silka/notes.jsonl`. `mcp` expone `silka_notes` para que el manager las lea.

En `ui`, el encabezado muestra el puerto del hub (vivo o caído) y cuántas sesiones hay. El TUI se dibuja en la pantalla alternativa y se restaura al salir (`SILKA_NO_FULLSCREEN=1` lo deja en el scrollback). ↑/↓ elige. Cada fila tiene ícono y color según el estado, el agente, el origen (`tú`, `claude-code`, `codex`…), el tiempo y una marca si hay mensajes en cola (`Q`) o notas (`N`). Si una sesión la lanzó otra, queda anidada debajo. A la derecha va el chat: Enter encola (⏳), Ctrl+Enter o Alt+Enter envían ya (⚡). ↑ elige un mensaje en cola y Esc lo borra. PgUp/PgDn, Inicio/Fin y la rueda mueven el chat. El encabezado del chat cuenta las interrupciones. `n` crea una sesión (agente con flechas, modelo opcional, prompt multilínea: Enter es otra línea y Ctrl+S envía). `m` deja una nota, `c` cancela con confirmación, `?` abre la ayuda y `q` sale. Sin hub, el error dice `corre: silka hub`.

`bridge` es el servidor MCP por stdio que reexpone las herramientas del hub (y `silka_notes`, `silka_state`, `silka_changes`, `silka_decide`, `silka_decisions`). Si el hub no está, lo arranca aparte y espera. `connect` / `disconnect` registran ese puente con el nombre `agent-rack`.

En `ui`, `e` abre la vista Estado del workspace de la sesión elegida: rama, HEAD, tareas, archivos, conflictos y decisiones. Si dos tareas en curso tocan el mismo archivo, la fila lleva `!` y queda una nota para el manager.

## Receta del workspace (`silka.json`)

Un `silka.json` en la raíz del repo (versionado) dice cómo se prepara, se levanta y se cierra el worktree
de cada tarea. Sin el archivo, Silka se comporta como antes.

```json
{
  "setup": { "win": "npm ci", "posix": "npm ci" },
  "run": { "dev": "npm run dev -- --port ${SILKA_PORT}" },
  "archive": "node scripts/limpiar-tarea.mjs",
  "copy": ["config/dev.local.json"],
  "ports": 10,
  "runMode": "concurrent",
  "shell": "pwsh"
}
```

- Con `"automaticMemory": false`, Silka no agrega recuerdos ni consejos al contexto ni propone aprendizajes por fallos. Podés seguir usando las decisiones, las notas y los comandos de memoria. El comportamiento por defecto no cambia.
- `ports`: tamaño del rango contiguo de puertos de cada tarea (por defecto 10). `SILKA_PORT` es el primero.
- `copy` y `.worktreeinclude`: archivos que git no versiona y que se copian al worktree. La lista de
  denegación de secretos (por defecto `.env*`, salvo `.env.example`) manda: sin una entrada explícita no se
  copia ningún `.env*`. Para llevar un `.env.local`, decláralo por su nombre (`"copy": [".env.local"]` o una
  línea en `.worktreeinclude`); esa entrada explícita gana sobre el patrón `.env*`, pero nunca sobre
  `.env.production`, `.env.*.production`, `*.pem`, `*.key`, `id_*`, `~/.ssh` ni rutas fuera del repo. Un
  comodín como `.env*` en `copy` no cuenta como entrada explícita y no abre secretos.
- Variables `SILKA_PORT`, `SILKA_WORKSPACE_PATH`, `SILKA_ROOT_PATH`, `SILKA_WORKSPACE_NAME`, `SILKA_TASK_ID`
  y `SILKA_DEFAULT_BRANCH` llegan a setup, run, verify, archive y al agente.
- `runMode: "exclusive"`: como máximo un `run` vivo por repo.
- `shell`: `pwsh`, `cmd` o `bash` (Git Bash). `${NAME}` se sustituye antes de lanzar el shell.

```
silka workspace run <tarea> dev      # lanza el run "dev" en el worktree
silka workspace ls <tarea>           # runs de la tarea y si siguen vivos
silka workspace stop <tarea> [dev]   # detiene el árbol de procesos
silka workspace archive <tarea>      # detiene, corre archive, quita el worktree
```

En Code Mode: `silka.workspace.run(taskId, name)`, `.stop(taskId, name?)`, `.runs(taskId)` y
`.archive(taskId)`. Una tarea solo puede usarlos sobre sí misma (SEC-16).

## Estado compartido

Cada turno que pasa por el shim anota en `<workspace>/.silka/` qué agente trabajó, desde qué commit y qué archivos tocó. `tasks.json` guarda la sesión, el origen, la rama, el commit base, el inicio, el fin, el estado y un resumen de una línea. Los archivos salen de comparar `git status --porcelain` y el hash de cada uno al empezar y al terminar. Si otro agente estaba en el mismo árbol, el archivo queda marcado como ambiguo. `decisions.jsonl` guarda decisiones con autor, fecha, sesión y texto.

Al empezar el turno, el shim antepone siempre como máximo 15 líneas, "Estado del proyecto (silka)": rama y HEAD, lo que cambiaron otros agentes en las últimas 2 horas, las tareas en curso y las últimas 3 decisiones. Si el prompt trae ese encabezado, se escapa y no sustituye al bloque real. Una tarea sin archivos dice "sin cambios". Sin repo git, el bloque es mínimo. No vuelca archivos.

Esas mismas líneas están en el bridge:

| Herramienta | Qué hace |
|---|---|
| `silka_state({workspace})` | El resumen compacto. |
| `silka_changes({workspace, since?})` | Cambios desde una fecha ISO (por defecto, 2 horas). |
| `silka_decide({workspace, text})` | Anota una decisión. |
| `silka_decisions({workspace, limit})` | Lee las últimas. |

Codex puede reenviar `SILKA_DEPTH` y `SILKA_AGENT` a sus servidores MCP con `env_vars` en `~/.codex/config.toml`. `silka connect codex` lo anota si falta. Cursor y OpenCode solo aceptan variables fijas (`--env` / `env`), no el valor del proceso padre. Si la variable no llega, el bridge toma la sesión en curso del mismo agente y workspace, guarda `parentSessionId` y `depth = profundidad del padre + 1`, y el TUI anida esa sesión debajo.

## Graphify (opcional)

[Graphify](https://github.com/graphify-labs/graphify) (`pip install graphifyy`) arma un grafo del repo. Silka no lo necesita: sin él, el estado, el bridge y el TUI siguen igual. `silka graph status` lo dice si no está instalado.

```bash
pip install --user graphifyy
npm run silka -- graph status .
npm run silka -- graph build .
npm run silka -- connect claude --with-graph
```

`graph build` corre `graphify extract <workspace> --code-only` (el AST, sin API) y deja `graphify-out/graph.json`. Si ese archivo existe, el bloque de estado agrega una línea con la ruta y las herramientas `query_graph`, `get_node` y `get_neighbors`. `--with-graph` registra el MCP (`graphify-mcp <graph.json>`) en ese harness.

## Cómo funciona

- [`shims/agent-shim.mjs`](shims/agent-shim.mjs) es el puente:
  - **Codex**: `codex exec --json`. El shim deja en stdout el hilo y el mensaje final, y manda el resto a stderr como pasos (`→ mcp agent-rack.opencode_run`, `→ $ cmd`), para que el resumen no arrastre el JSON.
  - **OpenCode**: `opencode run --format json`, leído línea por línea y traducido al formato JSON de Claude Code. Le indica el directorio de trabajo, porque OpenCode resuelve rutas relativas contra la raíz del repo git.
  - **Cursor**: `cursor-agent -p --output-format stream-json --stream-partial-output --trust`, leído línea por línea. `--permission-mode plan` se traduce a `--mode plan`. Con `workspace-write`: en macOS/Linux `--sandbox enabled --force` (sandbox real); en Windows Cursor no tiene sandbox, así que usa `--force` (desactívalo con `SILKA_CURSOR_FORCE=0` y Cursor solo correrá lo que permita `~/.cursor/cli-config.json`).
  - **Actividad en vivo**: cada paso de Cursor y OpenCode sale al momento por stderr (`→ read src/x.ts`, `→ $ npm test`, `✎ texto`). stdout queda en la línea final `{"type":"result",...}`, así el resumen del manager sigue corto.
  - En Windows lee el `.cmd` de npm en el PATH para encontrar el `.exe` o `.js` real. Así el prompt llega intacto (saltos de línea, comillas, `&`, `%`) y sigue funcionando aunque el CLI se actualice y cambie de ruta.
  - La salida cruda de la última corrida queda en `~/.config/silka/logs/last-<agente>.log` (y la anterior en `.1`), con tokens redactados. No se escribe dentro del repo.
- `agent-rack.config.json` lo genera el setup con rutas absolutas locales (está en `.gitignore`). Hay un ejemplo en [`agent-rack.config.example.json`](agent-rack.config.example.json).
- `.npmrc` mantiene desactivados los scripts de instalación por defecto. En Linux, el setup prueba el `node-pty` que usa agent-rack y recompila solo ese paquete cuando hace falta; no habilita los demás scripts.

## Diagnóstico: `silka doctor`

`silka doctor` revisa el entorno (Node, agent-rack y su config, carpeta de worktrees permitida, hubs y bridges
vivos, CLIs de los agentes, worktrees huérfanos, registro de repos, tamaño de notas y logs). Por cada punto dice
si está bien, qué falla y cómo arreglarlo. Solo lee: no arregla nada por su cuenta.

```bash
npm run -s silka -- doctor          # texto para la terminal
npm run -s silka -- doctor --json   # JSON para el manager; sale con código 1 si hay alguna falla
```

## Configuración, modelos, skills y revisión

Las reglas de enrutamiento y las skills viven en el repo. El registro de clientes, la configuración local y los logs se guardan aparte.

| Qué | Comando | Archivo |
|---|---|---|
| Preparar la config de Silka (vista previa; `--apply` escribe solo en la carpeta de Silka) | `silka setup [--apply]` | `~/.config/silka/` |
| Enrutar modelos por rol (planificar, implementar, revisar) y tamaño de tarea | `silka routing show` | `.silka/routing.json` |
| Skills por rol (implementador, revisor, verificador) inyectadas con tope de tamaño | `silka skills ls` | `.silka/skills/<rol>/*.md` |
| Memoria del proyecto: decisiones, aprendizajes y preferencias que se inyectan por alcance | `silka memory add\|ls` | `.silka/decisions.jsonl` |
| Revisión automática acotada antes de la bandeja (desactivada por defecto) | `silka review ls` | `.silka/review.json` con `"enabled": true` |

La revisión automática la hace un agente distinto del implementador, que solo lee el diff y la spec de la tarea y
no puede escribir en el worktree. Un hallazgo grave sube el riesgo de la ficha a alto y la aprobación espera a que
termine la revisión.

Los agentes que lanza Silka no pueden crear otros agentes, no ven las demás tareas y no reciben `.env`, llaves ni
`~/.ssh` (ver [Seguridad](#seguridad)).

## Pruebas

```bash
npm test                       # suite de Silka
node scripts/e2e-delegation.mjs # hub local real, CLI sintético, sin inferencia
npm run evals:smoke            # evaluación corta con modelo falso
```

El ensayo de delegación verifica el transporte, la reanudación y los worktrees. No sustituye una corrida con un CLI real ni demuestra por sí solo que el sandbox del sistema impida escrituras fuera del worktree. `npm run e2e:worktree` prueba el ciclo con un agente real y requiere un CLI configurado.

### Evals

`evals/` contiene una suite pequeña de calidad con un piso de precisión que sale con código 1 si no se alcanza, de
modo que sirve como puerta de merge. Por defecto usa un modelo falso y no necesita red ni gasta nada.

```bash
npm run evals           # suite completa
npm run evals:smoke     # subconjunto que bloquea un pull request
```

Cómo se aplican y qué está implementado hoy frente a lo que viene después: [docs/evals.md](docs/evals.md). El
benchmark de tokens del manager es otra cosa: [docs/benchmarks/README.md](docs/benchmarks/README.md).

## Problemas comunes

| Síntoma | Solución |
|---|---|
| `The 'X' model is not supported when using Codex with a ChatGPT account` | `npm run setup -- --codex-model <modelo válido>` (por ejemplo `gpt-6.1-sol`). |
| OpenCode: `API key has expired` o `requires more credits` | `opencode auth login`, o usa otro modelo con `--opencode-model`. |
| OpenCode: `OpenCode X or newer is required to use the free tier` | `npm i -g opencode-ai@latest` |
| Cursor: `Authentication required` | `cursor-agent login` |
| La tarea se queda colgada (modelo con rate limit) | Baja `timeoutSeconds` o cambia de modelo. Revisa `~/.config/silka/logs/`. |
| `workspace ... not allowed` | Agrega la carpeta con `npm run setup -- --workspace <dir>`. |

## Seguridad

- Por defecto la política es `workspace-write`. Codex la aplica con su sandbox. Un worktree separa ramas y cambios en Git, pero no es un sandbox. La protección efectiva de los demás CLIs depende del cliente y la plataforma; la tabla de Cursor detalla la diferencia.

### Qué implica cada política para Cursor

| Política | Cursor |
|---|---|
| `read-only` | `--mode plan`. No escribe. Sin `--force`. |
| `workspace-write` | macOS/Linux: `--sandbox enabled --force` (sandbox real de Cursor). Windows: `--force` sin sandbox, porque en headless Cursor rechaza todo comando fuera de su allowlist (por defecto solo `ls`). `SILKA_CURSOR_FORCE=0` lo desactiva. |
| `danger-full-access` | Añade `--force` (aprueba solo). Si el turno pide `--permission-mode plan`, gana `--mode plan` y no se usa `--force`. |

- Los agentes solo pueden trabajar dentro de `allowedWorkspaces`. El bridge rechaza un workspace con `..` o fuera de esa lista.
- agent-rack quita del entorno las variables que parecen secretos antes de lanzar cada agente. Cada CLI usa su propio login.

## Licencia

MIT. Incluye [agent-rack](https://github.com/lakpriya1s/agent-rack) como dependencia (MIT).
El diseño original de la idea está en [`docs/project-proposal.md`](docs/project-proposal.md).

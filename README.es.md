<p align="center">
  <a href="https://github.com/Abraham2106/agent-rack-silka">
    <img src="docs/assets/logo-silka.png" alt="Silka" width="100%" />
  </a>
</p>

<h1 align="center">Silka</h1>

<p align="center"><a href="README.md">English</a> · Español</p>

<p align="center"><strong>Dejá un equipo de agentes trabajando en tu computadora hasta que su objetivo pase tus pruebas.</strong></p>

<p align="center">
  Un coordinador local para Claude Code, Codex, OpenCode y Cursor, armado sobre <a href="https://github.com/lakpriya1s/agent-rack">agent-rack</a>.<br/>
  Funciona en Windows, macOS y Linux.
</p>

<p align="center">
  <a href="#instalación">Instalar</a> ·
  <a href="#delegar-una-tarea">Delegar una tarea</a> ·
  <a href="#ensembles">Ensembles</a> ·
  <a href="docs/reference.md">Referencia (en inglés)</a>
</p>

## Qué hace

- **Delegar.** Claude Code, o cualquier cliente que hable MCP, le da una tarea a otro agente y sigue con lo suyo.
- **Aislar.** Cada tarea de un proyecto tiene su propia rama y su propio worktree de Git. Tu checkout queda como estaba.
- **Compartir.** Varios clientes de la misma computadora abren el mismo proyecto, ven sus tareas y las continúan.
- **Trabajar solo.** Un ensemble es un coordinador con sus trabajadores. Divide el pedido, lee lo que entregan y pide correcciones hasta que un commit pasa las pruebas que elegiste.
- **Mirar.** Una interfaz de terminal y una página local muestran quién trabaja, en qué y qué ya pasó.

Silka usa los CLI de agentes que ya tenés, con tus cuentas. No hace push, no abre pull requests y no publica el hub.

## Estado

Silka está en beta y todavía no tiene una versión estable.

| Parte | Estado |
|---|---|
| Delegar, worktrees, proyectos compartidos, revisión y cola de merge | Funciona. Es lo que promete la beta. |
| Ensembles | Experimental y opcional. Están en la rama [`docs/silka-ensembles-direction`](https://github.com/Abraham2106/agent-rack-silka/tree/docs/silka-ensembles-direction) hasta que se unan a `main`. |
| Memoria, variantes, presupuestos, sincronización entre máquinas y las demás opciones `SILKA_RUN_*` | Experimental, apagado por defecto. No se midió cuánto aportan. |

Lo que sabemos hasta ahora de los ensembles:

- **Con agentes simulados:** 20 ensembles de 15 agentes corrieron en un solo hub. El trabajo sobrevivió a matar el hub a mitad de camino y nada se lanzó dos veces.
- **Con agentes reales:** en tres tareas pequeñas, un agente solo pasó todas las pruebas ocultas en unos tres minutos y el ensemble tardó entre tres y cinco veces más. Para algo pequeño, usá un solo agente.
- **Sin demostrar:** que un equipo le gane a un agente solo en trabajos grandes que se pueden dividir. Esa comparación sigue en curso.

## Instalación

Necesitás **Node.js** 20 o posterior (se recomienda 22), Git y al menos uno de estos CLI:

| Agente | Instalar | Iniciar sesión |
|---|---|---|
| Codex | `npm i -g @openai/codex` | `codex login` |
| OpenCode | `npm i -g @opencode/cli` (en Windows, la versión 1 pide antes `npm rm -g opencode-ai`) | `opencode auth login` |
| Cursor | [cursor.com/cli](https://cursor.com/cli) | `cursor-agent login` |

```bash
git clone https://github.com/Abraham2106/agent-rack-silka.git
cd agent-rack-silka
npm run setup
```

El setup instala las dependencias, encuentra tus CLI, escribe la configuración local y registra Silka en Claude Code. Reiniciá Claude Code al terminar. Después revisá el resultado:

```bash
npm run -s silka -- doctor
```

En Linux instalá antes Python 3, Make y un compilador de C/C++ (`python3` y `build-essential` en Debian y Ubuntu). Las [opciones del setup](docs/reference.md#setup-options) permiten elegir carpetas, modelos y permisos.

## Delegar una tarea

Pedíselo a Claude Code con tus palabras:

> Delegá a Codex la paginación de `/users`. No cambies el contrato de la API, corré las pruebas de integración y decime qué archivos cambiaste.

Una buena tarea dice cuatro cosas: qué hacer, qué no tocar, qué entregar y cómo comprobarlo.

Para usar el mismo hub desde los demás clientes:

```bash
npm run silka -- connect all
```

Un agente lanzado por Silka no puede lanzar otro, salvo que subas `SILKA_MAX_DEPTH`.

Para que varios clientes compartan un proyecto, o para darle a uno una conexión restringida, mirá [cómo delegar por alias y rol](docs/reference.md#delegate-by-project-alias-and-role).

## Ensembles

```mermaid
flowchart LR
    U["Tu pedido y tus pruebas"] --> C["Coordinador"]
    C -->|pide trabajo| H["Hub"]
    H -->|lanza, dentro del permiso| W["Trabajadores, un worktree cada uno"]
    W -->|commit| T["El hub corre tus pruebas"]
    T -->|veredicto| C
    C -->|pasan todas| G["Objetivo cumplido"]
```

Silka fija quién puede actuar, qué puede tocar, cuánto puede gastar y qué cuenta como probado. Cómo hacer el trabajo queda en manos de los agentes.

- **Solo cuenta una prueba que corrió.** Que un agente diga que terminó no prueba nada. El hub corre tus pruebas en una copia limpia del commit exacto.
- **Aguanta interrupciones.** Cada paso queda en un diario. Después de una caída o de esperar cuota, el hub sigue donde estaba.
- **Tiene límites.** Le das a cada ensemble una cantidad de turnos, una fecha de vencimiento y los agentes que puede usar.
- **Puede crecer.** Un ensemble puede pedir otros, con turnos y agentes que salen de los suyos. Frenar al padre los frena a todos.

Un ensemble se autoriza en un archivo de permisos que solo controlás vos:

```json
{
  "grants": [{
    "id": "<id del ensemble>",
    "project": "<id de la sesión del proyecto>",
    "agent": "codex",
    "mode": "workspace-write",
    "allowCodexCommits": true,
    "maxTurns": 60,
    "expiresAt": "2027-01-31T00:00:00Z",
    "coordinator": {
      "persist": true,
      "workers": { "maxActive": 4, "check": { "tests": ["test/all.test.mjs"], "protect": ["test"] } }
    }
  }]
}
```

1. Abrí el ensemble con tu pedido: [ADR-0032](https://github.com/Abraham2106/agent-rack-silka/blob/docs/silka-ensembles-direction/docs/adr/0032-named-ensembles.md).
2. Iniciá un hub propio con esos permisos: [ADR-0033](https://github.com/Abraham2106/agent-rack-silka/blob/docs/silka-ensembles-direction/docs/adr/0033-hub-authority.md).
3. Seguilo:

```bash
npm run silka -- ensembles serve               # página en vivo en 127.0.0.1
npm run silka -- ensembles stats               # pruebas fallidas, turnos por commit aceptado
npm run silka -- stop --all --config <perfil>  # pausa y cancela lo que está corriendo
npm run silka -- resume --config <perfil>
```

Las pruebas corren el código entregado con tus permisos y fuera del sandbox del agente. Usalas donde correrías ese código sin leerlo antes. El coordinador y sus trabajadores están descritos en el [ADR-0035](https://github.com/Abraham2106/agent-rack-silka/blob/docs/silka-ensembles-direction/docs/adr/0035-coordinator-workers.md).

## Interfaz de terminal

```bash
npm run silka -- ui
```

Muestra las sesiones, su estado y quién las lanzó. `n` crea una sesión, Enter le escribe a la seleccionada, Ctrl+E abre los ensembles y `?` muestra las demás teclas. La [referencia](docs/reference.md#terminal-ui) tiene todos los comandos.

## Configuración

| Archivo | Qué guarda |
|---|---|
| `silka.json` | Cómo se prepara, corre y archiva un worktree de este repositorio ([receta](docs/reference.md#workspace-recipe-silkajson)). |
| `.silka/routing.json` | Qué modelo usa cada rol y tamaño de tarea. |
| `.silka/skills/<rol>/` | Guías cortas para cada rol. |
| `agent-rack.config.json` | Agentes, carpetas permitidas y permisos de esta computadora. Lo escribe el setup y Git lo ignora. |

## Seguridad

- Los agentes solo trabajan dentro de `allowedWorkspaces`, con la política `workspace-write` por defecto.
- **Un worktree no es un sandbox.** Codex tiene el suyo. Cursor en Windows no tiene, y OpenCode depende de sus permisos ([detalles](docs/reference.md#cursor-policies)).
- Los agentes no reciben archivos `.env`, claves ni `~/.ssh`, y se quitan las variables que parecen secretos.
- El hub solo escucha en esta computadora y pide un token.

## Pruebas

```bash
npm test                        # toda la suite, sin modelo
npm run typecheck
node scripts/e2e-delegation.mjs # hub real, agente simulado
npm run e2e:worktree            # agente real: gasta tu cuota
```

## Problemas comunes

| Síntoma | Solución |
|---|---|
| Algo no arranca | `npm run -s silka -- doctor` dice qué falla y cómo arreglarlo. |
| `The 'X' model is not supported when using Codex with a ChatGPT account` | `npm run setup -- --codex-model <modelo compatible>` |
| OpenCode: `API key has expired` o `requires more credits` | `opencode auth login`, u otro modelo con `--opencode-model`. |
| OpenCode: `OpenCode X or newer is required to use the free tier` | `npm i -g @opencode/cli@latest` |
| OpenCode 2 escribe fuera del worktree | Poné `"*": "ask"` primero en `permission.external_directory` de tu `opencode.json`. |
| Cursor: `Authentication required` | `cursor-agent login` |
| `workspace ... not allowed` | `npm run setup -- --workspace <carpeta>` |

## Más

[Referencia](docs/reference.md) · [Arquitectura y decisiones](ARCHITECTURE.md) · [Requisitos](openspec/specs/) · [Cambios](CHANGELOG.md) · [Lo que viene después](FUTURE.md) · [Evals](evals/README.md)

Licencia MIT. [agent-rack](https://github.com/lakpriya1s/agent-rack) también es MIT.

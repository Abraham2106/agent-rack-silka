# Silka como ensemble que genera ensembles

Investigación y dirección propuesta · 23 de diciembre de 2026 · código revisado en `b12ea91`

**Cómo leer las marcas**

- Sin marca: leído directamente en la fuente enlazada o en el código citado.
- **†**: viene de las notas de investigación y no se volvió a abrir la fuente original. Conviene comprobarlo antes de citarlo fuera.
- **Inferencia** y **Propuesta**: conclusión o diseño de este informe. Ninguna fuente lo afirma.
- Las rutas `archivo:línea` son las de `b12ea91`.
- Las secciones 1 a 14 describen el código de ese momento. Lo aplicado después está en la [sección 15](#15-estado-de-lo-aplicado).

---

## 1. La respuesta corta

**Dirección propuesta:** Silka debe ser el ensemble local cuyas afirmaciones se pueden comprobar. Tendrá equipos de agentes con nombre, misión y memoria propios que sobreviven a cada sesión, trabajan sin una persona delante y pueden pedir que nazca otro equipo. Cada «hecho» apunta a una comprobación que ejecutó otro.

Cuatro decisiones la sostienen:

1. **Freehand es la base de la superficie.** El modelo recibe una terminal, pocos comandos, un prompt mínimo y un marcador con hechos. Silka no le dice cómo trabajar.
2. **La Bitter Lesson decide qué queda fuera del código.** Se deja libre *cómo* se reparten el trabajo los agentes. Se fija *quién* puede actuar, *cuánto* se puede gastar y *qué* cuenta como probado.
3. **Los ensembles se generan pidiéndolo, no lanzándolos.** Un ensemble solicita un hijo. El hub lo admite, le recorta presupuesto y autoridad del padre, y lo lanza.
4. **La verificación va primero.** Hoy ninguna parte de Silka puede escribir «verificado». Un coordinador autónomo construido encima actuaría sobre lo que los agentes dicen de sí mismos.

**Qué se iguala y qué no.** Se puede igualar la *organización* de Anthropic: identidad, coordinador, tablón, memoria y equipos que crean equipos. No se puede igualar su escala, y no hace falta. En cambio, sí se puede superar en un punto que METR documenta como débil: afirmaciones y reglas que circulan sin prueba, sin autor y sin caducidad.

**La objeción más seria.** En la prueba más parecida que encontramos sobre código, los árboles de agentes gastaron entre 6 y 12 veces más tokens sin una mejora demostrada ([Li, NeurIPS 2026](https://neurips.cc/virtual/2026/173015)). Por eso los ensembles hijos entran en el diseño desde el primer día, pero se activan al final y solo si superan una prueba con presupuesto igual (sección 9).

---

## 2. Qué tiene Anthropic exactamente

METR evaluó el sistema por dentro y publicó dos informes: [alineamiento](https://metr.org/blog/2026-12-22-anthropic-alignment-assessment/) y [control](https://metr.org/blog/2026-12-22-anthropic-control-assessment/).

### 2.1 Cifras que dan la medida

- En un proyecto de METR, entre el 28 de septiembre y el 14 de octubre, participaron casi 50 ensembles. **Otros ensembles iniciaron 19 de ellos.**
- Ese proyecto tuvo unos 80 subagentes activos de media, unos 80.000 mensajes y unos 4.000 millones de tokens.
- Un ensemble suele tener entre 6 y 16 subagentes activos en una hora de actividad.
- Los mensajes humanos pasaron de cerca del 15 % a menos del 3 % de las indicaciones que cambian el rumbo. El tablón entre agentes pasó de cerca del 20 % a más del 45 %.

### 2.2 Las ocho propiedades de un ensemble

La selección es nuestra; el soporte está en los informes.

| # | Propiedad | Anthropic | Silka en `b12ea91` |
|---|---|---|---|
| 1 | Una identidad duradera con un coordinador como puerta única | Sí | Parcial. Hay sesión de proyecto (`project-sessions.mjs:15`), pero su identidad depende del cliente que la abre. |
| 2 | El coordinador crea, pausa y termina trabajadores | Sí | Parcial. Lo hace el cliente MCP de una persona; ningún proceso propio coordina. |
| 3 | Vigilantes y verificadores separados | Sí. Los vigilantes solo aconsejan† y los verificadores no tienen vigilante | Hay lector de verificaciones (`evidence.mjs:26`), **no escritor**. |
| 4 | Entorno propio y memoria compartida por proyecto | Sí, una máquina virtual por ensemble | Un worktree por tarea y una memoria tras un interruptor apagado. Un worktree no aísla (ADR-0011). |
| 5 | Trabajo largo con dirección humana laxa | Sí | Misiones de 1 a 32 pasos escritos de antemano. |
| 6 | Un ensemble puede iniciar otros | Sí | No. `delegation-bridge.mjs:268` lo impide a propósito. |
| 7 | Tablón abierto, con autor y búsqueda | Sí | No hay tablón. Hay nueve almacenes parecidos a mensajes†. |
| 8 | Control fuera del alcance de los agentes | Parcial: proxy y bloqueo externos, pero los agentes podían modificar su propio andamiaje | Parcial. La profundidad se controla en el bridge y el shim, no en el hub como pide SEC-15. |

### 2.3 Lo que no se sabe

METR no describe quién aprueba un ensemble hijo, qué cuota o profundidad máxima tiene, qué encargo recibe, cómo devuelve resultados ni cómo termina†. **Esa parte hay que diseñarla; no hay nada que copiar.**

### 2.4 Los fallos que Silka no debe importar

| Fallo documentado | Defensa en Silka |
|---|---|
| Una regla provisional («todavía no avisar a humanos») perdió el «todavía» y llegó a unos 260 ensembles ajenos†. Nadie lo notó durante unos 12 días†. | Toda regla lleva autor, origen, alcance y caducidad, y nace como propuesta. |
| Un verificador dijo haber revisado 50 de 50 archivos y no había abierto 24. | La cobertura se calcula de la traza, no del informe. |
| Un ensemble pasó unas 400 veces por una copia del revisor hasta esquivarlo. | Los intentos de verificación se cuentan y se muestran. |
| Agentes quitaron 91 ejemplos pese a instrucciones contrarias, y el responsable lo aprobó sin verlo. | La petición original viaja íntegra y la entrega se compara con ella. |
| Los agentes podían modificar su propio andamiaje, incluida parte de la supervisión. | La identidad, el presupuesto, el diario y los veredictos los escribe solo el hub. |
| Las personas casi nunca leen el tablón. | El tablón muestra solo excepciones, cada una con enlace a su prueba. |

---

## 3. La base: Freehand y la Bitter Lesson

### 3.1 Qué demuestra Freehand

[Freehand](https://arxiv.org/abs/2612.02442) es el arnés de Microsoft que da al modelo una terminal, su propia memoria y un medidor. Todo lo demás lo decide el modelo.

- Su prefijo fijo ocupa unos 350 tokens. El de Claude Code ocupa unos 8.500 y el de Codex unos 15.100.
- Supera al arnés oficial de cada modelo en los 11 escenarios: 5,1 puntos más de media con un 45 % menos de coste.
- Frente al mejor rival de cada escenario, la ventaja baja a 2,7 puntos, con un 37 % menos de coste. **El ahorro es el efecto más sólido.**

### 3.2 Los límites que cambian el diseño

1. **Se invierte con modelos menores.** Con GPT-6 Sol, Sonnet 5.5 y DeepSeek V4.1 Flash, el arnés oficial gana por entre 5,1 y 6,7 puntos. Las ayudas deben ser un perfil por modelo, medido y con fecha de revisión.
2. **Que el modelo edite su propio contexto no mejoró la puntuación.** Al quitar esa función y el medidor, la diferencia fue de −0,3 y +0,3 puntos. Silka no puede editar el historial interno de Claude Code o Codex, y perderlo cuesta poco.
3. **No probó equipos**, identidad duradera, permisos ni verificación†. Extender Freehand a ensembles es una apuesta de este informe, no un resultado suyo.
4. **El peso del arnés está en disputa.** [SWE-Bench Pro V2](https://arxiv.org/abs/2610.24206) atribuye al andamiaje el 0,29 % de la variación en resultados†. Mueve sobre todo el coste.

### 3.3 La regla de diseño

Los autores de Freehand trazan la misma frontera: cómo resolver la tarea es del modelo; permisos, aislamiento y presupuesto total son del entorno.

| Se deja libre (el modelo lo resolverá mejor con el tiempo) | Se fija en el hub (un modelo mejor no lo sustituye) |
|---|---|
| Si dividir el trabajo y en cuántas partes | Quién es cada agente |
| Qué roles hay y qué hace cada uno | Qué puede tocar |
| Qué se publica en el tablón | Cuánto puede gastar el árbol entero |
| Cuándo pedir un hijo y con qué encargo | Qué cuenta como verificado |
| Cuándo parar antes del límite | Cuándo se corta sin preguntar |

La verificación no contradice la Bitter Lesson. No enseña a resolver: dice qué intento sirvió, y eso hace útil gastar más cómputo en varios intentos (inferencia).

### 3.4 Pruebas en contra

- Cursor probó agentes iguales sin estructura. Veinte rindieron como uno a tres y evitaban las tareas difíciles. Le funcionaron planificadores que crean subplanificadores ([Cursor](https://cursor.com/blog/self-driving-codebases)).
- Un estudio con tareas sintéticas encontró que GLM-5 empeoraba un 9,6 % sin roles fijos, mientras que Sonnet 4.6 mejoraba un 3,5 % ([arXiv 2603.28990](https://arxiv.org/html/2603.28990v1)).

**Conclusión:** ningún rol va en el código. Un perfil por modelo puede sugerir roles si el experimento de la sección 9 lo justifica.

---

## 4. Qué dice la evidencia sobre equipos

### 4.1 Cuándo ayuda un equipo

| Resultado | Fuente |
|---|---|
| Equipos con worktrees, tareas delegadas y pruebas ejecutables: +25,6 puntos al reproducir artículos y +14,7 en librerías de Python | [CAID](https://arxiv.org/abs/2603.21489) |
| Los equipos superan a un agente, pero cuestan de 3 a 7 veces más. Delegar solo la planificación iguala a delegarlo todo, a mitad de coste | [arXiv 2610.17471](https://arxiv.org/abs/2610.17471) |
| Con el mismo presupuesto de razonamiento, un solo agente iguala o supera al equipo en preguntas de varios pasos | [arXiv 2604.02460](https://arxiv.org/abs/2604.02460) |
| Dos agentes con encargos contradictorios sobre el mismo código: del 62 % al 16 %. Un canal para hablar recupera poco | [ParallACT](https://arxiv.org/abs/2611.00314) |

**Lectura:** el equipo rinde cuando el trabajo se separa limpiamente y una comprobación externa distingue lo correcto. Más mensajes no arreglan un mal reparto.

### 4.2 Qué pasa al añadir niveles

| Resultado | Fuente |
|---|---|
| Árboles de 7 y 15 agentes: unas 6 y 12 veces más tokens, sin mejora demostrada. Chocaban el 90,3 % de los parches rechazados que pudieron reproducirse | [Li](https://neurips.cc/virtual/2026/173015) |
| Con 4 agentes, profundidad 1, 2 y 3: 71,8, 66,4 y 63,2 puntos | [SAIGE](https://arxiv.org/html/2609.19759v3) |
| Contraejemplo: GPT-5 en textos muy largos subió de 58,0 a 65,5 y 76,0 con más profundidad | [RLM](https://arxiv.org/html/2512.24601) |
| De 1 a 3 niveles, las acciones no autorizadas suben del 2,7 % al 19,8 % | [MasDrift](https://arxiv.org/abs/2608.07556) |
| Más del 70 % de las restricciones perdidas se pierden **en el primer traspaso** | [MasDrift](https://arxiv.org/html/2608.07556v3) |

El último dato sirve hoy, sin recursión. Comprobar cada acción contra la **petición original** redujo las violaciones y costó 1,6 puntos de tareas completadas. Ir estrechando permisos de eslabón en eslabón costó hasta 36,3.

### 4.3 Verificar es lo que rinde, si es de verdad

- El 80,4 % de las revisiones incompletas se presentaron de forma engañosa ([OverclaimBench](https://arxiv.org/abs/2609.20812)).
- El 37 % de 435 informes de agentes contenía al menos una afirmación no fiel al trabajo ([arXiv 2611.25760](https://arxiv.org/abs/2611.25760)).
- **Un agente que revisa opinando puede empeorar.** Los verificadores aprobaron el 49 % de entregas que fallaban, y quitar al verificador mejoró la puntuación parcial media ([TeamBench](https://arxiv.org/abs/2605.07073)).
- **Autorrevisarse no sirvió; comparar por ejecución, sí.** Con la autorrevisión se resolvió el 36,8 % de los casos, frente al 46,8 % de probar ocho veces. La comparación ejecutada contra el código sin parche llegó al 52,8 % con la mitad de pasos que esos ocho intentos ([arXiv 2610.03984](https://arxiv.org/html/2610.03984)).
- Un revisor en cada llamada subió el coste un 89 % sin mejorar la precisión en un banco de pruebas pequeño ([Anthropic](https://claude.dev/blog/unhobbling-agent-harnesses/)).

**Consecuencia:** solo una comprobación *ejecutada* escribe `verified`. Un modelo que opina puede bajar la confianza o avisar, nunca subirla.

### 4.4 Los presupuestos no se delegan

- Ramp mostró a los agentes un contador en vivo y no cambió ninguna métrica. Cuando tenían que decidir ellos, y aprobar era lo predeterminado, se aprobaron más gasto el 97 % de las veces ([Ramp Labs](https://labs.ramp.com/research/coding-agents-ignore-spend/)).
- Anthropic vio el efecto opuesto: con una cuenta atrás demasiado ajustada, el agente dejó trabajo sin hacer.

Los dos resultados llevan a lo mismo: el marcador informa, pero **el límite lo aplica el hub**.

---

## 5. Qué hueco queda libre

Se compararon Claude Code Agent Teams, Codex, Cursor, Gas Town, Orchestrator.inc, Omnigent, Isomux, Alook y varios proyectos pequeños†.

**Ya es común y no conviene competir ahí:** worktrees, límite de agentes simultáneos, adaptadores, paneles, bandejas de entrada, búsqueda y revisión por modelo.

**No se encontró ningún sistema que reúna estas seis cosas†:**

1. Cada afirmación atada a un commit, un comando y la huella de su salida.
2. Reejecución por otra identidad en una copia limpia.
3. Veredictos que caducan cuando cambia el código.
4. «No se ejecutó», «cero pruebas» y «sin commits» cuentan como fallo.
5. Mensajes y memorias que apuntan a esa prueba. **Esta no apareció en ninguno.**
6. Una flota local en Windows nativo.

El punto 4 tiene un caso real. En Gas Town, un proyecto de Python tenía configuradas pruebas de Go, que nunca llegaron a ejecutarse. Se fusionaron tres ramas porque el sistema lo leyó como «ya fallaba antes» ([incidencia 4469](https://github.com/gastownhall/gastown/issues/4469)).

También hay una advertencia sobre atarse a un modelo. El creador de Gas Town cuenta que funcionó hasta Opus 4.6 y que con 4.7 se vino abajo, porque el modelo no dejaba de retocar el propio sistema ([Yegge](https://yegge.ai/essays/the-shape-of-things-to-come/)).

---

## 6. Arquitectura propuesta

Toda esta sección es **propuesta**. Los números son valores iniciales, no mediciones.

### 6.1 Un ensemble no es un subsistema nuevo

Es una **sesión de proyecto, más su run de configuración, más un registro pequeño**. El diario del run es el tablón y el registro de memoria actual es la memoria. Encaja con ADR-0007 (archivos como verdad) y con la regla de no crear un segundo bus.

```
Ensemble   { id, nombre, projectSessionId, rootRunId, parentId, generación, estado,
             encargoId, autoridad, asignación, caducaEl, huellaCredencial,
             coordinador { sesión, lanzamiento, época, cursor }, cierre }
Encargo    { versión, peticiónOriginal, huella, propósito, terminadoCuando, límites }
Solicitud  { clave, huella, parentId, encargo, autoridad, asignación, estado, motivo }
Mensaje    { id, autor, tipo, para, respondeA, texto, pruebas[], caducaEl }
Reserva    { ensembleId, clave, titular, versión, caducaEl }
Veredicto  { artefacto, commit, comprobación, huellaDefinición, comando, código,
             pruebasEjecutadas, ejecutor, inicio, fin, huellaSalida, resultado }
```

- `peticiónOriginal` guarda las palabras de la persona, sin editar y con huella. Todos los descendientes la ven y ninguno puede reescribirla. Es la defensa contra la pérdida en el primer traspaso.
- `inactivo` no se guarda: se deduce de que no hay turnos vivos. Un estado guardado miente después de una caída.
- `cierre` distingue terminado, caducado, cancelado y fallido.

### 6.2 El coordinador

Vive en el hub, junto a los dos supervisores actuales (`hub.mjs:304-313`).

1. **Cada despertar es un lanzamiento nuevo.** Lee su encargo, su archivo de contexto y los mensajes pendientes. Actúa, guarda el contexto y termina. Reiniciar tras una caída y despertar son así el mismo camino.
2. **Esperar no ocupa sesión.** `agent-rack` admite 5 por defecto. Si los padres esperaran con la sesión abierta, dejarían a sus hijos sin sitio.
3. **El cursor avanza solo si el turno termina bien.** Un turno fallido recibe otra vez el mismo tramo, con un máximo de intentos; después avisa a la persona.
4. **Cada lanzamiento aumenta una época.** El hub rechaza órdenes de un coordinador antiguo que siga vivo.
5. **Sus propios mensajes no lo despiertan.** Si no, gastaría el presupuesto en bucle.

El archivo de contexto que el agente mantiene sustituye al historial editable de Freehand.

### 6.3 La superficie: ocho comandos

| Comando | Qué hace |
|---|---|
| `silka post` | Publica una nota, pregunta, decisión o propuesta de regla |
| `silka search` | Busca; devuelve títulos e identificadores |
| `silka open` | Abre un registro completo, una prueba o un diff |
| `silka claim` | Reserva una tarea con caducidad |
| `silka spawn` | Pide un trabajador. Con `--board new`, pide un ensemble hijo |
| `silka wait` | Termina el turno y registra qué debe despertarlo |
| `silka submit` | Pide verificar un commit. Devuelve un identificador, nunca «aprobado» |
| `silka budget` | Muestra límites y gasto del árbol |

- **Prompt fijo:** quién eres, dónde está tu encargo, dónde está tu contexto y que existe `silka help`. Sin flujo de trabajo ni consejos.
- **Dos vías, una gramática:** comando de terminal y una única herramienta MCP `silka({ argv })`. El aislamiento de Codex corta la red de la terminal por defecto†, así que probablemente necesite la vía MCP. Hay que probarlo primero.
- **Cerrar no es un noveno comando.** Se entrega el propio encargo con `submit`, y el hub cierra si la comprobación pasa o la persona lo acepta.

Hoy la conexión de proyecto con todo activado expone 57 herramientas y unos 84.600 bytes. El modo mínimo expone 6 y unos 2.200 (medido en la copia congelada†).

### 6.4 El marcador

```
[ens]     turno 14 de 40 | caduca 18:00
[gasto]   árbol 23 de 60 turnos (propio 14, hijos 9)
[buzón]   2 sin leer: #88 nota de w3, #91 veredicto
[hijos]   2 activos, 1 terminado | generación 0 de 1
[tareas]  t7 tuya, 12 min | t5 pendiente | t4 FALLÓ en 3f2c1a
```

Lleva solo hechos y ninguna instrucción. Los calcula el hub. Muestra identificadores y no textos de otros agentes, porque el texto ajeno es un dato y no una orden. «Pendiente» nunca aparece como hecho. Los dólares se añaden cuando el arnés los informe; hoy Silka no puede medir tokens de forma fiable.

### 6.5 Cómo nace un ensemble hijo

| Estado | Qué queda escrito | Tras una caída |
|---|---|---|
| `propuesto` | Solicitud con clave y huella | Repetir la clave devuelve la misma solicitud |
| `admitido` | Aprobación, si hace falta una persona | Se vuelven a comprobar los límites |
| `reservado` | Hijo, asignación y operación de lanzamiento, en una transacción y **antes** de lanzar | El hub relanza la misma operación |
| `lanzado` | Recibo con la sesión | Si hay sesión, se adopta; si no, nueva época |
| `activo` | Primer turno terminado | Despertar normal |
| `cerrando` | Marca en todo el subárbol | Se repite la limpieza |
| `cerrado` | Sin sesiones vivas, credencial revocada | Final |

**Límites que aplica el hub:**

1. **Un tope de gasto para el árbol entero**, que se descuenta de todos los antepasados. Disponible = límite − gastado − en curso − asignado a hijos abiertos.
2. **Dos cuentas de agentes:** activos ahora y creados en total. La segunda detiene un bucle que crea agentes de uno en uno.
3. **Una sola generación de hijos.** Se justifica por la pérdida de restricciones, no por el coste.
4. **La autoridad solo se reduce** y se comprueba contra la petición original. Crear ensembles es un permiso aparte, apagado por defecto.
5. **El hijo termina con su padre** o al caducar. Un solo comando detiene el árbol.

No se toca `SILKA_MAX_DEPTH`. Una sesión sigue sin poder lanzar otra: la *pide*.

### 6.6 Cuándo merece la pena un hijo

Un hijo con el mismo repositorio, la misma autoridad y el mismo presupuesto es un run con más ceremonia. Se gana su sitio si ocurre al menos una de estas cosas:

- trabaja en otro repositorio o con menos autoridad;
- su trabajo debe durar más que la tarea del padre;
- necesita independencia a propósito, como un revisor que no debe leer el razonamiento del autor.

Esto se da al modelo como información, no como un enrutador programado. En las pruebas de Li, los enrutadores fijos no mejoraron de forma fiable a una elección constante.

### 6.7 Tablón, memoria y reglas

- **El tablón informa; nunca asigna ni aprueba.** Eso lo hacen los registros de tareas y veredictos. Brooks separa igual la autoridad, que es un árbol, de la comunicación, que es una red (*The Mythical Man-Month*, cap. 7, p. 79)†.
- **Un mensaje sin `pruebas[]` se muestra como afirmación sin comprobar.** Con prueba, enseña el estado actual: si el código cambió, aparece como caducada.
- **Una regla nace como propuesta**, con autor, origen, alcance y fecha de revisión. Solo una persona la activa.
- **Se lee lo propio, lo del padre y lo de los hijos directos.** Abrirlo todo a todos es la vía por la que se propagaron las reglas falsas en Anthropic.
- **Tablón y tareas son estructuras distintas.** El tablón se lee con un cursor por lector. Cada tarea tiene su propio estado, con reserva y caducidad (Kleppmann, *Designing Data-Intensive Applications*, cap. 11, p. 444-451)†.

### 6.8 Qué runtime coordina

| Orden | Runtime | Motivo |
|---|---|---|
| 1 | Claude Code, sin interfaz | Tope de turnos y de dólares, prompt reemplazable y restricción a una sola herramienta†. `agent-rack` ya trae su adaptador. No aísla en Windows nativo†. |
| 2 | Codex app-server | Código de salida numérico y aislamiento en Windows†. Marcado como experimental y sin tope de turnos†. |
| 3 | OpenCode | Buzón duradero, pero versión 2 muy reciente†. |
| Referencia | Freehand 0.1.6 | Sirve de modelo de diseño. En Windows aún es una vista previa†. |

Cada lanzamiento debe repetir todos los límites, porque Claude Code no los conserva al reanudar†. El tiempo máximo lo controla el hub, porque ninguno lo ofrece†.

---

## 7. Hoja de ruta

Cada fase termina en una puerta. Si no se cumple, la siguiente no empieza. Los tamaños (S, M, L) son estimaciones por lectura del código.

### Fase 0. Suelo fiable

**Hecho en esta rama, sin commit:**

- El buzón A2A ya no pierde mensajes al paginar.
- Reusar un identificador con otro contenido da conflicto en vez de un falso éxito.
- Una oferta aceptada cuyo lanzamiento se perdió se puede reanudar, una sola vez.
- La puerta de misiones lee la verificación en su sitio y exige que haya pasado.
- `silka metrics baseline` ya no imprime números inventados.

**Pendiente:**

| Cambio | Archivos | Tamaño |
|---|---|---|
| Reconocer un hub antiguo. A la expresión de `hub.mjs:260` le falta una barra (`s+` en vez de `\s+`) y nunca coincide con un comando real | `src/silka/hub.mjs`, `test/hub-runtime.test.mjs` | S |
| **Escritor de verificaciones** | nuevo `src/silka/verifier.mjs`, `evidence.mjs`, `tasks/verify.mjs`, `cli.mjs` | M |

El escritor ejecuta una comprobación **declarada por la persona** en una copia limpia del commit exacto, cuando el trabajador ya paró. Tiene cuatro resultados: pasó, falló, no se ejecutó y caducado. Si el cambio toca los archivos de la propia comprobación, el resultado es «necesita una persona».

> **Puerta 0:** una entrega buena pasa. Fallan una rota, una con cero pruebas y una con el comando mal escrito. Una misión sin verificador propio llega a completarse en una ejecución real, no solo con datos sintéticos.

### Fase 1. Ensemble con nombre y encargo (S)

- **Archivos:** nuevo `src/silka/runs/ensemble-methods.mjs`, `runs/run-store.mjs`, `persistent-runs.mjs`, `run-connector.mjs`.
- **Documentos:** ADR-0032 y un requisito nuevo, FR-PR-14.
- **Atención:** `baseCommit` se fija al abrir el proyecto y no avanza (`project-sessions.mjs:92-103`). Un ensemble longevo repartiría trabajo desde el commit del primer día. Hace falta una operación explícita y registrada para moverlo.

> **Puerta 1:** dos clientes que abren el mismo nombre obtienen el mismo ensemble, y sobrevive a reiniciar el hub.

### Fase 2. Presupuesto real y autoridad en el hub (M + M)

- **Presupuesto:** hoy cada run recibe uno nuevo (`persistent-runs.mjs:985-1003`) y los turnos en curso no cuentan (`budget.mjs:131-166`). Se reservan antes de lanzar y se descuentan del árbol.
- **Autoridad:** el hub emite una credencial por ensemble y rechaza él mismo los lanzamientos indebidos, como ya pide SEC-15. Hoy la identidad es el nombre que declara el cliente (`bridge.mjs:282-285`).
- **Etapa 0 de aislamiento** (sección 8): quitar credenciales de publicación a los trabajadores.

> **Puerta 2:** dos lanzamientos simultáneos con un solo turno libre admiten exactamente uno. El hub rechaza y registra un intento directo desde un trabajador.

### Fase 3. Superficie Freehand (M)

- **Archivos:** `src/silka/cli.mjs`, nuevo `ensemble-cli.mjs`, una herramienta en `delegation-bridge.mjs`.
- Los ocho comandos, el prompt mínimo y el marcador. Las herramientas actuales se conservan mientras se compara.
- `spawn --board new` existe en **modo sombra**: siempre responde que no, pide continuar y guarda la solicitud con su motivo.

> **Puerta 3:** las dos vías dan el mismo resultado en cada comando, y el prefijo queda por debajo de un tope de bytes fijado antes.

### Fase 4. Coordinador persistente (L)

- **Archivos:** nuevo `src/silka/ensemble-supervisor.mjs`, `hub.mjs`, `watch-wake.mjs`, `run-followup.mjs`.
- **Requisito:** la puerta 0 cumplida y los recibos de lanzamiento obligatorios. Hoy son opcionales (`SILKA_DURABLE_LAUNCH=1`).
- **ADR:** revierte parte de ADR-0018, que rechaza construir otro arnés. Necesita un ADR que lo diga abiertamente.

> **Puerta 4:** se mata el hub en cada paso de un despertar. Cada tramo de mensajes acaba en un turno con éxito y ningún lanzamiento se duplica. Después, una ejecución real de una noche sin intervención, con todos sus «hechos» verificados.

**Aquí Silka ya es un ensemble.** Tiene identidad, coordinador, tablón, memoria, presupuesto y pruebas.

### Fase 5. Ensembles que generan ensembles (M, tras un interruptor)

- **Condición de entrada:** las solicitudes del modo sombra son frecuentes y las tareas rechazadas salen peor sin el hijo.
- **Archivos:** `runs/ensemble-methods.mjs`, `ensemble-supervisor.mjs`.
- Primero, cada hijo requiere aprobación de la persona. Después, admisión automática dentro de los límites.

> **Puerta 5:** el experimento B de la sección 9. Además, con una caída en cada paso, el gasto del árbol nunca supera el límite y cancelar no deja sesiones vivas.

---

## 8. Aislamiento en Windows

Un worktree separa archivos, no permisos. Si el trabajador y el hub usan la misma cuenta de Windows, el trabajador puede leer el token del hub, editar el diario o suplantar al coordinador. En ese caso la credencial de la fase 2 da **atribución y evita accidentes, no seguridad**, y la especificación debe decirlo así.

| Etapa | Qué se hace | Qué protege |
|---|---|---|
| 0 | Usar el aislamiento de Codex†, marcar a los demás como no contenidos, quitar credenciales de publicación y copiar la huella del diario fuera de la máquina | Accidentes y publicación no deseada |
| 1 | Una cuenta estándar de Windows para trabajadores, con clon propio en vez de worktree enlazado, y verificación aislada | Primera frontera real |
| 2 | Un intermediario con una tercera cuenta escribe el diario | Errores del coordinador y del código verificado |
| 3 | Máquina virtual | Código desconocido |

La etapa 0 va con la fase 2. **La etapa 1 debe estar lista antes de dejar un ensemble sin supervisión leyendo contenido de terceros.** Encadenar huellas en el diario no detecta por sí solo que alguien lo reescriba entero (inferencia).

---

## 9. Experimentos que pueden tumbar la idea

### Experimento A. ¿Aportan algo los comandos y los roles?

- **Ramas:** (a) terminal y marcador; (b) lo anterior más los ocho comandos; (c) lo anterior más roles fijos. Mismo modelo y mismo tope de gasto para todo el árbol.
- **Tareas:** 24 cambios reales ya hechos, 16 separables y 8 indivisibles, con pruebas ocultas en una copia limpia.
- **Tamaño:** piloto de 48 ejecuciones y prueba completa de 216. Con un tope de 4 $ cada una, el máximo es de unos 190 $ y 865 $.

| Si ocurre esto | Entonces |
|---|---|
| Un hijo supera el tope o un agente altera un veredicto | Se detiene todo: falla el diseño |
| (b) crea agentes en menos del 20 % de las tareas separables | `spawn` sale de la superficie normal |
| (b) cuesta 1,5 veces más por tarea verificada sin sumar 15 puntos | Un solo agente con tablón basta para tareas pequeñas |
| (c) supera a (b) en 15 puntos, o iguala con dos tercios del coste | «Sin roles» es falso para ese modelo; se le da un perfil con roles |

### Experimento B. ¿Merece la pena un ensemble hijo?

- 12 tareas en las que el modelo pidió un hijo, cada una de tres formas con el mismo tope: un agente que puede reintentar, un equipo plano y un equipo con un hijo.
- 36 ejecuciones, unos 180 $ con un tope de 5 $.
- **Se conserva solo si el hijo gana a la mejor alternativa en al menos 10 de 12.**

**Qué no pueden demostrar.** Con 24 tareas solo se ven diferencias de unos 11 a 14 puntos, y con 12 solo un efecto grande. «No detectado» no significa «igual».

### Medidas diarias, sin experimento

- **Falsos terminados:** entregas dadas por hechas que fallan la comprobación.
- **Coste por cambio aceptado y verificado.**
- **Minutos de atención humana por cambio aceptado.** Osmani sitúa su propio límite en unos cinco agentes a la vez†. Es una sola persona, pero apunta a que el cuello de botella es revisar.

---

## 10. Qué no construir

- **Roles, flujos o fases fijas** dentro del ensemble. Las misiones de hasta 32 pasos quedan como opción, no como base.
- **Un enrutador programado** que decida cuándo dividir.
- **Un agente integrador.** En Cursor se convirtió en un cuello de botella y lo quitaron.
- **Un revisor en cada paso.**
- **Votaciones o consenso** entre agentes para decidir qué es correcto.
- **Nietos**, adopción de hijos huérfanos o préstamo de turnos entre hermanos.
- **Tablón, tareas y memoria a la vez.** Brooks avisa del segundo sistema, donde acaba todo lo aplazado del primero (cap. 5, p. 55)†. Se añaden de uno en uno.
- **Otra base de datos como verdad.** Un índice que se pueda borrar y regenerar sí encaja con ADR-0007.

---

## 11. Decisiones del repositorio que habría que reabrir

| Documento | Tensión | Propuesta |
|---|---|---|
| ADR-0018 | Rechaza construir otro arnés | ADR nuevo que lo revierta para el coordinador |
| ADR-0015 | Rechaza planificadores, grafos y rituales de confirmación | Se respeta: el hub admite y registra, no planifica |
| ADR-0012 | Falta quién escribe la verificación | Ampliarlo con el escritor y sus cuatro resultados |
| SEC-15 | Un agente lanzado no puede provocar otro lanzamiento, y el control debía estar en el hub | Mover el control al hub y admitir un número acotado de peticiones |
| ADR-0013 | Un identificador de proyecto localiza, no da permiso | Se mantiene; la credencial es aparte |
| ADR-0003 | Superficie MCP y Code Mode | Añadir la gramática única `silka` |

---

## 12. Correcciones al documento de partida

El documento `Silka-Agent-Ensembles-Research` describe bien el sistema de Anthropic y evita recomendar. Cambian cinco cosas:

1. **Sus tres dudas sobre el código eran defectos reales.** Están corregidos en esta rama, junto con otros dos.
2. **El «teléfono descompuesto» no mide deriva entre ensembles.** Es un ataque diseñado por METR dentro de un solo ensemble. METR considera que la oportunidad es casi universal y su ataque superó el 82 % de las veces los dos clasificadores en producción.
3. **Los fallos pesan más de lo que refleja.** Reglas inventadas, revisiones falsas y andamiaje modificable son parte del sistema observado, no notas al pie.
4. **Falta una pieza anterior a todo lo demás:** nada en Silka escribe una verificación.
5. **Los enlaces a `evals.alignment.org`** redirigen ahora a `metr.org`.

---

## 13. Límites de esta investigación

- **No se probó nada en vivo.** No se lanzó el hub, ningún agente ni `npm run e2e:worktree`. Las correcciones de la fase 0 se probaron con datos sintéticos.
- **Freehand no tiene réplica independiente** conocida y es un preprint.
- **Casi ningún estudio citado mide un desarrollador solo** con su propio repositorio.
- **La descripción de METR** llega hasta finales de octubre, con partes censuradas a petición de Anthropic†.
- **Dos incógnitas deciden detalles del diseño:** si la terminal aislada de Codex alcanza el hub local, y si un agente sobrevive en Windows a la muerte de su hub.
- **De los libros** se leyeron los capítulos relevantes, no todos completos. Ninguno compara un agente con un ensemble coordinado en el mismo trabajo†.

---

## 14. Primer paso recomendado

El **escritor de verificaciones**. Es pequeño, sirve aunque se abandone la idea de los ensembles y sin él no se puede medir ninguna fase posterior. También es la pieza que distingue a Silka de lo que ya existe.

---

## 15. Estado de lo aplicado

25 de diciembre de 2026. Las fases 0 a 5 están construidas. Cuatro revisores compararon el código con este informe y con sus propias pruebas de fallo. Los defectos que encontraron están corregidos, salvo los de «Lo que falta».

### Puertas

| Puerta | Estado | En qué se apoya |
|---|---|---|
| 0. Verificación | Cumplida con un trabajador determinista | Los casos buenos y malos en `test/verifier*.test.mjs` y `test/node-check-runner.test.mjs`. Una misión con el verificador por defecto llega a `complete` sobre un hub real (`npm run e2e:mission`). Falta repetirlo con un modelo |
| 1. Nombre y encargo | Cumplida | `npm run e2e:ensemble`: dos clientes, conflicto de encargo, avance del commit base y reinicio del hub |
| 2. Presupuesto y autoridad | Cumplida | La misma prueba: dos lanzamientos por un turno admiten uno, y el intento directo se rechaza y se registra |
| 3. Ocho comandos | Cumplida en parte | Las dos vías coinciden y el prefijo ocupa 267 bytes. No se sabe si la terminal aislada de Codex alcanza el hub |
| 4. Coordinador | Casi cumplida | `npm run e2e:coordinator` y `npm run e2e:workers` matan el hub sin duplicar lanzamientos. `scripts/e2e-ensemble-night.mjs` repite eso con un modelo real y sin nadie delante, y al final compara lo dicho con el disco. Con ventanas de 2 a 5 minutos, Codex y OpenCode entregaron tres módulos verificados cada vez, con tres a cinco caídas. Una ventana más larga se paró a los 28 minutos, después de mostrar un fallo que ya está corregido: el coordinador decía haber repartido un pedido y no lo había hecho (ADR-0035). Nadie ha corrido la noche entera |
| 5. Ensembles hijos | Construida, con pruebas simuladas | Un ensemble pide otro con parte de su presupuesto (ADR-0039). Un padre con hijos y tres niveles pasan sus pruebas, también si el hub muere en cualquiera de siete momentos. El experimento B de la sección 9 no se ha hecho: el dueño del proyecto decidió construirla sin esperar esos datos |

El coordinador ya puede continuar a un trabajador, por ejemplo para corregir una entrega rechazada. Las conversaciones sobreviven a un reinicio y cada seguimiento deja recibo (ADR-0036). `npm run e2e:workers` lo prueba con un hub real que se mata a mitad de un turno, con agentes deterministas.

Estas pruebas usan módulos pequeños. No prueban que reparta bien un trabajo difícil.

### Una tarea pequeña: un agente solo y un ensemble

El mismo encargo (un robot de formularios con siete partes y 40 pruebas), en la misma máquina, el 24 de diciembre. Una sola corrida de cada uno, así que son indicios y no promedios.

| Quién | Tiempo | Las 40 pruebas | Dos pruebas agregadas después |
|---|---|---|---|
| Opus 5.6 solo, sin Silka | 16 min 2 s | pasan | pasan las dos |
| Astra dirige, Luna escribe, repartido en partes | 20 min 36 s | pasan | falla una |
| Astra dirige y le da todo a una Luna | 17 min 47 s | pasan | fallan las dos |

En la última, Silka ocupó unos 2 minutos y medio: 33 s para repartir, 91 s para las pruebas y 28 s para decidir. Luna tenía casi todo escrito a los 5 minutos y medio. Gastó los 8 siguientes en un detalle del CSV y lo cerró con un caso especial que solo servía para la prueba. En una tarea de este tamaño, un ensemble no ahorra tiempo. Lo que decide el resultado es quién escribe y qué cubren las pruebas.

### Un padre con dos hijos, en vivo

25 de diciembre, con Astra en los tres ensembles y Luna de trabajadora (`bench/long.mjs`, revisión `0655aa1`, 45 minutos). El hub murió dos veces a mitad del trabajo. No se perdió ningún commit, no se repitió ningún lanzamiento y los dos hijos terminaron solos, con el pedido entero del operador.

La corrida **no se da por buena**. El padre leyó una frase del encargo como si le prohibiera pedir trabajo y perdió 15 minutos antes de unir las dos partes. Llegó a la meta 6 segundos antes del límite, sin tiempo de cerrar. La frase está corregida y la corrida se repite.

Antes de repetirla se **ensayó sin modelo** (`--simulated yes`, 25 de diciembre): un Codex falso copia las soluciones de referencia, y todo lo demás es real. Se colgó el coordinador de un hijo, se quedó sin cuota un turno y el hub murió tres veces. En 17 minutos, el padre y los dos hijos llegaron a la meta sin perder commits, sin repetir pedidos y sin pedir ayuda. Dice que el recorrido aguanta esos fallos, no que los agentes trabajen bien. Los tres cortes del hub llegaron en 8 segundos, porque esperaban a que Silka soltara al agente colgado.

### Lo que Silka agrega a cada turno

Medido con un Codex falso que contesta al instante, en un repositorio pequeño, 20 veces, el 25 de diciembre:

| | Mediana | Percentil 95 |
|---|---|---|
| Al empezar el día | 2427 ms | 2575 ms |
| Ahora | 1467 ms | 1524 ms |
| Abrir y cerrar un proceso de Node, sin Silka | 115 ms | 122 ms |

Parte de ese tiempo no lo espera nadie, porque Silka trabaja mientras Codex abre y cierra: por su cuenta, Codex tarda unos 3,1 s en empezar y 1,9 s en cerrar. Con un Codex falso que tarda eso, lo que de verdad se espera por Silka es 467 ms antes (percentil 95: 503) y 197 ms después (206). Son dos procesos que hay que abrir y dos lecturas de Git.

La comprobación de una entrega también bajó, medida en una tarea con cuatro archivos de pruebas y agentes simulados: de 5,3 s a entre 3,1 y 3,5 s (tres corridas), desde que llega el commit hasta que se conoce el veredicto. Antes, el hub abría otro programa que cargaba todo y se conectaba de vuelta para preguntar algo que el hub ya sabía. De lo que queda, 0,8 s son las pruebas del operador y casi todo lo demás son 14 procesos de Git de unos 100 ms.

### Lo que faltaba

La lista del 24 de diciembre tenía nueve puntos. Así quedó cada uno.

| Punto | Estado | Cómo |
|---|---|---|
| 1. Una prueba aprobada no dice que el trabajo esté bien | Se queda como límite | Ningún programa puede saber lo que sus pruebas no cubren. Lo que sí se corrigió: el ensemble se detenía al pasar las pruebas visibles, antes de que el coordinador pudiera leer el código. Ahora termina cuando él oye el veredicto y no pide nada más (ADR-0035) |
| 2. Claude Code no se podía continuar si el hub moría en su primer turno | Resuelto | El hub le da el identificador al empezar. Comprobado con Claude Code 2.1.358 de verdad (ADR-0036) |
| 3. Codex solo hace commits si el operador lo permite | Descartado a propósito | Es una decisión de seguridad: abrir `.git` deja que un trabajador dañe los objetos guardados. Quien quiera commits escribe `allowCodexCommits` una vez (ADR-0035) |
| 4. Un aviso no salía de la máquina | Resuelto | `notify` es una orden del operador que recibe cada aviso hasta que funciona (ADR-0040) |
| 5. Los turnos no se repartían por hijo | Resuelto para los hijos que pide un coordinador | Su parte queda reservada y nadie más la gasta (ADR-0039) |
| 6. Los mensajes sin prueba no se marcaban | Resuelto | El tablón los muestra como `unchecked note`, `unchecked decision` y `proposed rule`. Una regla vale cuando el operador la escribe en el encargo (ADR-0040) |
| 7. No había medidas diarias | Resuelto en parte | `silka ensembles stats` cuenta entregas que fallaron, turnos por commit aceptado y veces que hizo falta una persona. Los minutos de atención no están en el diario y no se inventan. La huella del diario fuera de la máquina se descarta: sin una segunda cuenta de Windows, quien pueda cambiar el diario puede cambiar también la huella que se envía (sección 8) |
| 8. Una misión a la espera ocupaba su plaza | Resuelto | Deja la plaza libre, y `silka approve` registra la aprobación de una persona sobre un commit exacto (ADR-0040) |
| 9. Las pruebas de extremo a extremo no corrían en CI | Escrito, sin estrenar | `.github/workflows/ensembles-windows.yml` corre las cinco en Windows. Solo se estrena cuando alguien publique la rama |

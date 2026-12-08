# ADR-05 / especificación de avance: protocolo v2 de Persistent Runs

**Estado:** propuesta para un corte vertical de Silka. Los resultados anteriores motivan el diseño; no son pruebas de esta implementación.  
**Alcance:** registro local por proyecto autorizado, creación explícita de runs, inbox y envío de texto, evidencia bajo demanda y recibos escritos por el host. La integración con el activador de GitHub es optativa. No hay una automatización nueva implícita.

## Contexto y evidencia

- **Catarina, recibo tardío.** El resultado observado fue código 0 para la prueba sin PostgreSQL; la saga completa no quedó verificada. El recibo, aunque llegue tarde, debe conservar su vínculo con el intento y turno que realmente ejecutó esa prueba. El aviso no puede cerrar el último intento por proximidad temporal, ni convertir una prueba parcial en aceptación de la saga.
- **Comentario de Vercel ajeno.** Un comentario de integración no relacionado llegó al canal de GitHub. Un PR compartido tiene ruido; el disparador externo puede abrir un turno, pero antes de consultar evidencia o actuar Dot debe comprobar destinatario, autor y marcador exacto y resolver el evento por la ruta autorizada. El cuerpo del comentario nunca da permisos ni órdenes.
- **Activador #8.** El recorrido sintético ejercitó el activador nativo con un resultado controlado. Eso valida el mecanismo probado de emisión; no demuestra un worker de producción, persistencia de Runs, la recepción de un turno real de Dot para esta nueva implementación o ahorros de tokens. Por separado, el ensayo manual anterior demostró un despertar causal por GitHub mediante un único comentario retransmitido, sin horario; tampoco equivale a un E2E de v2.

## Decisión

Silka conserva el detalle. Los modelos ven **texto útil, un ID para profundizar y, cuando corresponde, un recibo corto con alcance**. Reusar la autoridad de proyecto y los contratos de observación de Agent Rack. **Runs depende del contrato del Rack, nunca al revés.** El proceso normal de delegación no abre la base de Runs, no invoca GitHub y no espera a Dot.

| Límite | Responsabilidad |
|---|---|
| Rack | Sesión, turno e identidad de ejecución observada; ningún conocimiento de Runs ni de comunicaciones externas nuevas. |
| Runs | Registro local, proyecto → corrida → tarea/intento → sesión y turno, secuencia, texto libre, recibos, proyección y punteros. |
| Host observador | Obtiene observaciones del Rack por una interfaz admitida y confirma qué turno corresponde a un intento vinculado. Solo el host puede añadir un recibo de ejecución. |
| Activador optativo | Reutiliza el ID del evento ya persistido para enviar `silka:completed <eventId>` al destino autorizado; no transporta el recibo ni inventa otra identidad. |
| Dot y demás clientes | Leen, responden y eligen su siguiente acción. La autoridad de un cliente viene de su identidad y el proyecto, no de un nombre o rol dentro del texto. |

### Autocrítica y alternativas

- **Parnas, ocultar decisiones que cambian.** Poner todos los objetos canónicos en las herramientas expondría decisiones de almacenamiento y obligaría a cambiar prompts cuando evolucione el registro. Separar contrato semántico y proyección. Riesgo inverso: esconder demasiado hace que el modelo adivine; por eso el alcance del recibo va en la vista corta y el detalle queda a una llamada.
- **Brooks, costo de coordinación.** No imponer planificador, ritual de acuse, DAG ni un turno por mensaje. Una lectura trae varios pendientes, con texto libre y referencias opcionales. La separación de módulos reduce dependencias de código, no garantiza ahorro de coordinación ni justifica sumar más agentes.
- **Freehand y Bitter Lesson.** Ofrecer primitivas que sobrevivan a un cambio de modelo: buscar evidencia, responder y reanudar. No inyectar este ADR ni exigir categorías, claves o reportes del modelo. No confundir libertad con quitar autenticación, aislamiento o verificación; el host aplica estos límites. Cualquier apoyo adicional compite contra el mínimo por modelo/arnés y puede retirarse.
- **Dot proactivo, sin ruido.** Cuando una señal autorizada lo reanude, Dot puede traer varias novedades válidas, hacer trabajo útil dentro del encargo y avisar al usuario solo del resultado o bloqueo relevante. No obliga al usuario a relanzar, y tampoco toma la mera llegada de una señal como permiso. Sin activador, la lectura y reanudación manual siguen disponibles. No fingir que hay un turno real si solamente se publicó un comentario.
- **Alternativas descartadas para este PR:** publicar documentos o logs en GitHub, sustituir el registro por comentarios, obligar a los agentes a escribir marcadores o introducir un broker/daemon global. Todas elevan el acoplamiento o el ruido; ninguna resuelve por sí sola autenticidad ni causalidad.

## Contrato del primer corte

1. **Adopción e identidad.** Crear la corrida solo mediante una operación explícita, en el registro local del proyecto autorizado. Usar IDs opacos y registrar la vinculación a la identidad de proyecto y el intento; un ID de corrida no concede acceso. No importar sesiones históricas de forma automática. La creación no arranca un worker ni suscribe una automatización. El protocolo existente del Rack y sus comandos no cambian.
2. **Proyección MCP v2, solo en clientes autorizados.** `silka_run_inbox({runId, after?, limit?})` devuelve `items / nextCursor / hasMore` con página corta por defecto, máximos internos y cursor opaco de la corrida. `silka_run_send({runId,text,to?,replyTo?})` guarda texto libre, autor autenticado y secuencia; si hay respuesta/destinatario, validar pertenencia y alcance. `silka_run_evidence({eventId,detail?})` devuelve `found / pending / unavailable` y el bloque autorizado que se pidió, no el registro crudo. Un ID ajeno y otro desconocido son indistinguibles. No convertir lectura de inbox en acuse ni en acción aplicada.
3. **Ejecución, afirmación y verificación distintas.** Un participante solo escribe mensajes. El host confirma el vínculo `proyecto → run → intento → Rack sessionId + turn` antes de persistir el recibo y asignar el evento. El turno es una identidad observada, no un número que el modelo puede afirmar. No inferir coincidencias por timestamps, ruta, nombre ni «último turno». Si falta el vínculo o evidencia, se queda pendiente/sin observar; no asignar código 0 por defecto. Distinguir salida normal, señal, bloqueo y terminal desconocido. Verificación es un bloque aparte, ligado a criterio, alcance y digest/versiones; si esa verificación no está implementada en el corte, responder `not_verified` y no exponer un escritor ficticio.
4. **Idempotencia fuera del prompt.** Para conexiones que puedan conservar metadatos, un cliente autenticado aporta una identidad estable por operación lógica en el sobre, fuera de los argumentos del modelo. Deduplicar por proyecto, corrida, actor autenticado y operación más clave, con conflicto si cambia el payload. **`id` de JSON-RPC solo correlaciona la respuesta a un request; no sirve como clave persistente entre conexiones.** Si el transporte concreto no admite retener/reemitir el mismo metadato por operación lógica, no anunciar replay seguro ni reenviar una escritura ambigua automáticamente. El cursor restaura posición de lectura, no confirma efectos.
5. **Entrega optativa de señales.** Persistir evento y una intención de notificación antes del POST; usar solo el mismo ID, destino fijado y emisor esperado. Una respuesta ambigua se concilia con comentario exacto, del emisor esperado y en el PR autorizado. Si no hay prueba de aceptación, detener el reenvío automático; la evidencia local sigue disponible. Este mecanismo no promete exactamente un envío remoto ni prueba que se abrió un turno. Si el puente completo queda fuera del PR, declarar qué componentes son compartidos y cuál todavía necesita cableado real.

## Criterio para avanzar y riesgos

| Comprobar | Qué cuenta como evidencia |
|---|---|
| Aislamiento y contrato | La vista v2 está opt-in, un proyecto ajeno no puede leer ni enviar y el MCP normal conserva contratos. Intentar inyectar recibo como participante, `replyTo` cruzado y metadato no autenticado; sin mutación. |
| Correlación tardía | Dos turnos de una sesión con recibos fuera de orden y un ID incorrecto. El recibo tardío queda exclusivamente en el intento que corresponde; el exit 0 parcial se proyecta como no verificado para la saga. |
| Reconexión y consistencia | Reinicio con registro existente; varias páginas sin saltar ni duplicar novedades; persistencia y concurrencia probadas. Repetir una escritura con el mismo metadato y luego con payload modificado. Reciclar un id JSON-RPC en otra conexión y comprobar que no concede deduplicación. No asumir que el SDK conserva metadatos: validarlo con el cliente real antes de declarar replay entre conexiones. |
| Filtro de activación | Comentario Vercel ajeno, marcador inválido, actor distinto y duplicado. Los tres primeros no producen efectos de Runs. Un evento válido se resuelve con el mismo ID y permiso. Si hay E2E real, registrar por separado evidencia persistida, comentario, turno, lectura y acción; requerir host/cliente autorizados, un arnés y observador realmente soportados, PR de ensayo y activador admitido ya armado. No usar horario para afirmar despertar causal. |
| Ergonomía, no jaula | Contrastar salida y esquema v2 con v1, igual modelo, tareas, herramientas y permisos; medir tokens realmente enviados, llamadas, tiempo, calidad comprobada y errores de lectura. Usar bloques por modelo/arnés; no reportar ahorros sin correr la ablación. |

**Riesgos abiertos:** las interfaces actuales del Rack pueden omitir número de turno o exit code; sin identidad estable no vincular el resultado ni usar coincidencias débiles. Escrituras simultáneas y fallos de disco obligan a validar recuperación del estado, no solo un caso exitoso. Un evento remoto puede llegar con la PC apagada: distinguir señal recibida de evidencia local pendiente. No confundir un test sintético, una consulta exitosa o un POST con E2E real.

**No incluido:** verificador genérico, multi-host, migración de todo Persistent Runs, automatización por defecto, garantía de ahorros o latencia, exportación de historiales y despliegue. Una mejora futura debe poder cambiar la proyección o el activador sin reescribir los recibos ni alterar Agent Rack.

**Referencias de diseño:** [Parnas, modularización](https://doi.org/10.1145/361598.361623), [Brooks, The Mythical Man-Month](https://courses.cs.duke.edu/fall18/compsci408/readings/mythical_man_month.pdf), [Freehand](https://microsoft.github.io/FreeHand/), [Sutton, The Bitter Lesson](https://nparikh.org/assets/pdf/sipa6545/readings/sutton-bitter-lesson.pdf), [MCP Tools](https://modelcontextprotocol.io/specification/2025-11-25/server/tools).

## Contraste con el activador de ADR-04

ADR-04 conoce un turno y genera un identificador de notificación; no es un buzón ni un almacén de recibos. ADR-05 agrega esos dos componentes, sin sustituir el trayecto existente. Con `watch-completion --run <runId>` la emisión usa el ID creado al persistir el recibo. Sin `--run` se conserva el comportamiento anterior. El archivo de estado de ADR-04 sigue siendo el dueño de un envío y debe reutilizarse al reanudar; esta versión no coordina publicaciones a través de varios archivos u hosts.

### Uso del corte implementado

- Agregá `"persistentRuns": true` al perfil JSON local del conector autorizado, fuera de Git. Un conector sin ese campo no anuncia herramientas nuevas. Este corte no monta el conector dentro de un worker aislado: lo usan clientes/coordinadores explícitamente configurados.
- En ese MCP, `silka_run_open({projectSessionId})` crea una corrida y devuelve su ID. Iniciá una delegación con el flujo existente; el observador adopta ese **turno explícito**, no enumera trabajo histórico. `silka_run_observe` consulta Rack; no acepta código de salida, recibo, ni supuesto estado que el caller le pase.
- Para enlazar la señal, ejecutá `silka project watch-completion <projectSessionId> <sessionId> --config <perfil> --repo <owner/name> --pr <n> --state <archivo> --run <runId>`. El destino tiene que estar autorizado por el operador y la escucha de Dot se configura aparte. El despertar resuelve `eventId` con `silka_run_evidence`, o lee el buzón con su cursor.
- Los IDs de operación viajan en `_meta["silka/operation-id"]`, cuando el cliente MCP soporta conservarlos; el esquema de argumentos no se los pide al modelo. `to` es enrutamiento dentro de un proyecto, no un canal privado. Esta versión registra ejecución, no certifica criterios de producto: devuelve `not_verified`. Una corrida no termina por observar un turno.
- Almacenamiento: un snapshot privado con un lock por registro, escritura temporal con fsync y rename, sin servicios ni librerías nuevas. Reescribe el snapshot en cada mutación; es un corte local de volumen acotado, no un diseño escalado ni garantía de supervivencia ante pérdida de disco. Medir antes de migrar a otro almacenamiento.

La prueba reproducible sin publicar es `node scripts/e2e-delegation.mjs`: conecta un hub/MCP real, usa un worker sintético, abre y reabre el buzón, observa un turno y confirma que el ID local coincide con el del publicador simulado. El modo con `SILKA_E2E_COMPLETION_PR=owner/repo#n` y GitHub CLI autenticado realiza un POST real, solo en el PR autorizado. Para afirmar que abrió un turno de Dot hace falta además observar un evento real del disparador.

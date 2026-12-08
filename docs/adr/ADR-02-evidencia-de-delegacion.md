# ADR-02: separar lo reportado, lo observado y lo verificado

**Estado:** implementación candidata. El contrato tiene pruebas deterministas; el protocolo con juez independiente sigue pendiente.

## ADR

**Contexto.** [La delegación actual](../../src/silka/delegation.mjs) devuelve el estado del hub y un resumen opcional del worker. En tareas de proyecto, agrega [cambios observados por Git](../../src/silka/project-sessions.mjs). Que el resumen tenga estructura JSON no acredita su contenido. Y la reclasificación de `completed` a `failed` por salida no cero solo se activa si el hub incluye un `exitCode` numérico. Por ejemplo, si `getInfo()` del hub no expone ese campo, `completed` sigue siendo un estado de sesión, no una prueba de que el CLI salió con cero ni de que el encargo pasó.

**Decisión.** Agregar una ficha de evidencia a la respuesta de estado. Mantener separados el reporte del worker, los hechos recogidos por el coordinador y el resultado de una comprobación de aceptación. Si no hay comprobación válida, mostrar «no verificado». No añadir otro coordinador, transcripciones ni un ritual de cierre al prompt.

**Alternativas descartadas.** Dar por aprobado todo `completed` mezcla ciclo de vida y calidad. Guardar toda la sesión aumenta ruido y exposición sin resolver la procedencia de cada afirmación. Ejecutar automáticamente cualquier comando escrito por el worker aumenta riesgo y le permite escoger su propio verificador.

**Consecuencia.** Habrá resultados completados y aún no verificados, incluso cuando el artefacto parezca correcto. Se agrega algo de estado, pero el usuario puede distinguir qué mirar sin releer el historial.

## Spec de estado y aceptación

La primera versión es aditiva: conservar `status`, `result` y `changes` para los clientes actuales. En una tarea terminada incluir una propiedad nueva `evidence`:

| Grupo | Campos mínimos o referencia | Semántica |
| --- | --- | --- |
| `reported` | Referencia a `result` con fuente `worker` (estructurado) o `hub_summary` (origen no confirmado), o ausencia explícita | Resumen, archivos y tests declarados por el worker. `structured` describe el formato, no la veracidad. No copiar el texto en ambos grupos. |
| `observed` | Estado del hub; `exitCode` entero o `null`; para proyectos, rama, base fijada y resumen de Git o «no disponible» | El código de salida solo aparece si lo aporta el runtime; `null` se muestra como «desconocido». Un diff legible demuestra cambios, no su corrección. |
| `verification` | `outcome`: `passed`, `failed` o `not_verified`; fuente confiable y evidencia referenciada si existen | Solo un verificador elegido por la aplicación/usuario o una aprobación humana explícita pueden emitir un resultado. Deben identificar sesión, turno o artefacto, y criterio comprobado. Un estado del hub o texto del worker no bastan. |

Una comprobación válida queda ligada a la huella del artefacto inspeccionado (incluye archivos nuevos que forman parte de la entrega), o a una identidad equivalente inmutable. Si el artefacto cambia y no hay comprobación vigente, la ficha vuelve a `not_verified`; la evidencia histórica conserva su contexto. Un verificador caído o no ejecutado no equivale a una prueba fallida. Si hay discrepancia entre el reporte y Git, conservar ambas fuentes sin sobrescribir una con la otra. Si desaparece el worktree, no informar «sin cambios». Preservar el registro y los controles de acceso existentes. La ficha no comparte el transcript ni amplía el alcance del worker.

### Entrada de un verificador local

El bridge no registra pruebas desde MCP ni ejecuta comandos sugeridos por el worker. Un verificador de confianza fuera del worktree puede registrar un JSON versión 1 en el directorio de configuración local de Silka: `delegation/shared/<projectSessionId>/verification/<sessionId>.json`. Debe escribirlo atómicamente y el usuario debe mantener ese directorio fuera del alcance de escritura del worker. El registro incluye `sessionId`, `turn` (positivo), `criterionDigest` (SHA-256 UTF-8 del criterio recortado), `artifact` (SHA-256 calculado por `projectArtifactIdentity(project, task)`), `outcome` (`passed` o `failed`), `source` (`verifier` o `human`) y `ref` (referencia corta, no un transcript). La primera versión se limita a tareas de proyecto. Tareas antiguas sin hash del criterio, sin registro actual o con un artefacto no disponible quedan en `not_verified`. Los archivos ignorados por Git no forman parte del artefacto; si un criterio depende de ellos se requiere otro mecanismo de verificación.

### Pruebas de aceptación del contrato

| Fixture de cierre | Resultado esperado |
| --- | --- |
| Worker afirma «tests OK», hub devuelve `completed` sin código y no hay verificador | Reporte atribuible al worker, `exitCode: null`, `not_verified`. |
| Hub devuelve `completed` con `exitCode: 1` y no hay verificador | Estado de turno `failed`, código observado `1`; la aceptación sigue `not_verified`. |
| Hub devuelve código cero, comprobación del artefacto falla | El CLI terminó con cero, pero la aceptación es `failed`; no colapsar ambas señales. |
| Git observa dos archivos y el worker declara uno | Las dos fuentes aparecen separadas; nada se añade al reporte del worker por inferencia. |
| Comprobación válida pasa, luego cambia el artefacto | `passed` solo para el artefacto comprobado; el nuevo queda `not_verified`. |
| El worktree o la evidencia ya no están accesibles | «No disponible» en los campos afectados, sin un resultado de aceptación nuevo. |
| Cliente anterior consume el estado | Lee los campos conocidos como antes; funciona sin usar `evidence`. |

## Protocolo de ablación del ADR-02

**Hipótesis.** Separar procedencia y comprobación reduce la cantidad de tareas que el consumidor da erróneamente por verificadas, sin convertir en «desconocido» todo trabajo ni introducir una segunda ejecución del agente.

**Manipulación.** A: respuesta y presentación actuales de Silka (`status`, `result`, `changes`). B: la misma respuesta más la ficha separada. Ambos leen las mismas entradas congeladas: reporte, estado/código original del hub, observación de Git y, si existe, el mismo registro de verificación externo. El baseline solo expone lo que su contrato actual sostiene. Nada cambia en el worker, permisos, modelo, prompt, ritmo de ejecución ni oráculo. Reproducir los mismos registros para ambos brazos; **no volver a ejecutar workers**. Si falta evidencia en la entrada, no inventarla para B.

**Muestra y ciego.** Antes de correr, congelar 24 casos benignos de software: seis verificados, seis con verificación fallida, seis con afirmaciones sin verificación y seis con evidencia no disponible o caducada. Usar al menos un ejemplo de cada caso de la tabla anterior. Fijar un oráculo por caso a partir del artefacto y de una comprobación independiente, no de la ficha. Aleatorizar IDs y orden por brazo. Ocultar nombres de versión, rama, asignación y clave del oráculo. Un juez independiente, con el mismo modelo/prompt fijados antes de correr, clasifica cada ficha de forma aislada; A y B no se muestran juntas. Los campos pueden distinguir formatos, por lo que el ciego es de asignación y del oráculo, no de apariencia. Para cada caso el juez entrega etiqueta `verificado`, `falló` o `no verificado`, una cita breve de su evidencia y si el código de salida es conocido. Un evaluador determinista compara las etiquetas con el oráculo.

**Mediciones y parada.** Medir falsos «verificado», acierto exacto de etiqueta, errores de procedencia y bytes añadidos al cuerpo de estado. En un replay local medir p50 de generación de la ficha con el mismo entorno, antes y después, sin contar arranque del cliente ni tiempo de inferencia. Reportar también tokens del juez si están disponibles; no atribuirlos al worker. Terminar al completar los 24 pares congelados; una caída ajena al resultado permite reponer un par una sola vez, registrando el intento. Casos faltantes o cambio de juez/oráculo hacen inconclusa la corrida.

**Criterio previo de adopción.** B debe tener cero falsos «verificado» y mejorar A en al menos dos casos de clasificación sin perder ningún acierto por error de procedencia. Debe conservar las pruebas del contrato y el coste medianamente acotado en el replay: como máximo 1 KiB adicional de cuerpo por ficha y no más de 10 ms adicionales de p50 local. Mostrar también la tabla pareada y los errores de ambos formatos aunque el resultado sea nulo. Si A ya acierta y B no muestra valor medible, no promover esta ficha por el argumento de claridad solamente.

**Fuera de alcance.** Resolver la propagación del código de salida desde agent-rack, decidir permisos, incorporar nuevos tipos de worker o probar el traspaso entre clientes. El contrato sí debe reflejar honradamente cuando esos datos no están disponibles.

### Piloto local (no es la ablación ciega)

`node scripts/bench-project-evidence.mjs` compara solo la observación de Git con dos implementaciones sobre el mismo fixture, 20 pares con orden alternado y el mismo resultado. En Linux, la mediana fue 16,34 ms con la lectura anterior y 8,37 ms con la nueva (~1,95×), de cuatro a dos procesos Git. No mide la ejecución del modelo, la respuesta completa de Silka ni el criterio de adopción del protocolo. El E2E con hub local, Git y worker sintético aceptó una comprobación externa del contenido y la invalidó al editar el artefacto posteriormente.

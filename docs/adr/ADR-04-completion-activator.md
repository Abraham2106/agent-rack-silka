# ADR / especificación: señal optativa de finalización de Silka

**Estado:** propuesta para el primer PR; sin resultados de pruebas de esta implementación.  
**Antecedente:** en un ensayo sin horario, un timer externo de Windows terminó y Dot reenvió manualmente un identificador al PR borrador #7. El comentario abrió otro turno de Dot 5,74 s después de la salida local, contando el reenvío. Eso demuestra el transporte en ese ensayo, no un relé nativo, un worker de Silka ni una latencia habitual.

## Decisión y límites

Un operador puede ejecutar un observador local para **una delegación explícita dentro de una sesión de proyecto Silka y un PR autorizado**:

```text
silka project watch-completion <projectSessionId> <sessionId> --config <profile> --repo <owner/name> --pr <n> --state <file> [--turn <n>] [--timeout-ms <ms>]
```

La CLI verifica que la sesión de delegación pertenece al proyecto mediante la ruta autorizada de Agent Rack, y espera que esa delegación llegue a un estado terminal y deja una señal mínima por GitHub. El adaptador v1 usa el CLI local `gh` autenticado contra github.com; no imprime ni guarda credenciales. El observador es de una sola ejecución, no un daemon global y no modifica el flujo normal del Rack. No abre PR, no fusiona, no comenta desde los workers ni cambia el checkout. Configurar el disparador de Dot y demostrar que despierta es una prueba E2E separada de enviar el comentario.

**Dependencia:** la CLI del observador consume el contrato existente del Rack; el Rack nunca importa ni espera al observador, al cursor o a GitHub. GitHub es un adaptador reemplazable, no un requisito de delegación. Se elige un observador local y un archivo privado de estado antes que un proceso global o un broker. Sin cambios a los esquemas del Rack; acceso a sesiones existentes solo por el mecanismo admitido.

**Libertad del agente:** el worker recibe el mismo encargo, no instrucciones de reportar en un formato especial, tocar un archivo marcador o esperar un webhook. El estado terminal lo observa el runtime, no se infiere del texto del agente. El observador transporta una señal, no dicta estrategia ni califica la entrega.

## Contrato

- **Alcance fijo:** validar proyecto, identidad de la delegación, repositorio y PR antes de enviar; el cursor pertenece a esa vinculación. Reusar con otra sesión/destino debe fallar sin publicar. El destino viene de argumentos autorizados y se fija al iniciar, nunca de datos que diga el worker. Credenciales de GitHub con permisos mínimos al repo de destino. No usar comentarios de otros PR como confirmación.
- **Terminal ≠ éxito:** `completed` con resultado de error se representa como finalizado con error; `failed` y `cancelled` explícitos son terminales. Una cancelación solicitada, timeout de consulta o desconexión no constituyen confirmación de estado terminal. No adivinar un éxito a partir de la mera finalización; cuando falte evidencia de resultado se conserva como desconocido. La publicación externa no incluye esa distinción.
- **Identidad de entrega:** vincular cada intención a una delegación/intento terminal confirmado dentro de la sesión y a un único destino. El comentario es una marca opaca por evento, por ejemplo `silka:completed <opaque-id>`; el prefijo significa «terminal», no «éxito». No enviar ID privado de sesión, prompts, paths, logs, diffs, nombres de tareas ni estado interno. El turno de Dot resuelve la marca mediante el archivo local de estado previamente acordado y la trata como dato, no como permiso.
- **Selección explícita:** no enumerar ni reenviar el historial. Al reanudar, resolver primero la intención registrada para la misma delegación. Por defecto se observa el turno 1 y se espera hasta 30 minutos; el turno debe estar confirmado y un turno posterior no se confunde con el elegido. Cada consulta al Rack tiene su propio plazo.
- **Cierre y fallos:** apagar no cancela workers. Errores transitorios no fabrican finalizaciones; reportar el problema y preservar el cursor. Un cursor corrupto, una autorización inválida o un destino distinto no se corrigen reseteando silenciosamente. La pausa, terminación o falta del CLI no detienen el Rack.

## Entrega con pérdida de respuestas

1. Verificar que el intento es terminal y pertenece a la sesión autorizada. Generar marca opaca, persistir **intención pendiente** antes de emitir el efecto. Escrituras atómicas del cursor y exclusión de escritores para ese cursor; no deduplicar solo en memoria.
2. Enviar una vez al PR. Al recibir éxito concluyente, persistir recibo con referencia de comentario y completar intención.
3. Si el resultado es ambiguo, al reiniciar buscar una coincidencia **exacta**, del emisor autorizado y en el PR vinculado; paginar lo necesario. Si se encuentra, registrar el recibo sin republicar. Si la consulta es incompleta o una escritura previa todavía podría hacerse visible, conservar el pendiente y no reintentar a ciegas. Sin coincidencia concluyente, detenerse e informar estado ambiguo; v1 no vuelve a enviar una intención pendiente, incluso si la búsqueda no devuelve comentarios.
4. La escritura local y GitHub no comparten transacción. No prometer exactamente una entrega remota bajo todas las fallas. La deduplicación que se anuncia se limita al archivo de estado, marcador y escenarios verificados; copiar o perder el cursor no es una recuperación soportada.

## Aceptación antes de merge

| Caso | Evidencia que se exige |
|---|---|
| Composición optativa | Pruebas existentes de Rack verdes y una delegación normal con observador/GitHub caídos o no configurados, sin invocar el transporte nuevo. |
| Validación de alcance | Cursor o payload desvinculado, repo/PR inválido y sesión no autorizada no generan POST. Un comentario de otro autor, modificado o de otro PR no concilia. |
| Estados y privacidad | Activo no publica; finalizar normal, finalizar con error, fallar y cancelar confirmadamente producen como máximo una señal por intento en el recorrido probado. No publica cancelación solicitada. El body tiene únicamente la marca opaca; ni el prompt ni el transporte piden que el worker la genere. |
| Crash y reinicio | Cubrir caída tras grabar intención, GitHub acepta y pierde respuesta, consulta de comentarios falla y proceso reinicia. En el primer caso se conserva la intención ambigua sin POST; el segundo recupera el comentario existente; el tercero mantiene duda sin segundo POST. Cursor inválido no se resetea; dos escritores no publican dos veces. |
| Prueba real acotada | Con una delegación Silka benigna y disparador ya armado en un PR de prueba, confirmar cero turnos previos, salida terminal del worker, comentario nativo del observador y turno de Dot ligado al evento sin horario. Registrar tiempos de cada tramo y verificar alcance del payload. Cerrar el PR de prueba sin merge y desactivar el disparador. Si algún tramo no está habilitado en el entorno, reportarlo pendiente y distinguirlo de pruebas con dobles. |

**Fuera del primer PR:** inbox bidireccional y vueltas de continuación, control de corridas completo, activación nativa de Dot, operación multi-host, creación automática de automatizaciones y SLA de latencia. La integración aprovecha Silka ahora y no pretende resolver todo Persistent Runs.


## Uso de la primera versión

1. Prepará un PR abierto y la escucha de Dot solo para ese destino. En la máquina de confianza, verificá `gh auth status --hostname github.com`.
2. Delegá por la vía habitual de Silka. Pasale los IDs y un archivo de estado nuevo fuera de Git; conservá ese mismo archivo para reanudar. Ejemplo:

   ```sh
   silka project watch-completion <projectSessionId> <sessionId> \
     --config ~/.config/silka/project.json --repo owner/repo --pr 7 \
     --state ~/.config/silka/turn-1-completion.json
   ```

3. La tarea de Dot debe conocer la ubicación autorizada del estado y validar el autor y destino del comentario. Si llega antes de que la CLI guarde el ID de comentario, puede comparar el evento con la intención pendiente. Un comentario ajeno no autoriza acciones.
4. Si `gh` falla después de persistir la intención, la próxima ejecución solo verifica el comentario existente. En caso ambiguo, preservar el archivo; no crear otro para forzar un envío.

**Protocolo:** `node --test test/project-completion.test.mjs` para semántica y fallos; `node scripts/e2e-delegation.mjs` ejecuta un hub real, un worker sintético y el publicador simulado sin escribir en GitHub. Para el ensayo remoto, armar previamente la escucha y correr el mismo script con `SILKA_E2E_COMPLETION_PR=owner/repo#7` y `gh` autenticado. Ese opt-in envía un comentario real y no se utiliza en CI. No confundir una respuesta HTTP de GitHub con evidencia de que Dot recibió el evento.

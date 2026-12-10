<!-- Provenance: copied verbatim (body unedited) from ref origin/docs/silka-ablation-protocol (f3f021535d374f936e57899a3fa044938d135f3d), path docs/experiments/worker-guidance-ablation.md, by TRIAGE-D-ABLATION-SETUP. -->

# Ablación: contrato mínimo frente a flujo guiado

**Estado:** protocolo propuesto; no ejecutado. Los criterios de abajo no son resultados.
Complementa las [evals de calidad](../evals.md) y el [benchmark de tokens del manager](../benchmarks/README.md), pero no sustituye ninguno. La pregunta acá es: **¿prescribir el método mejora el resultado del worker, manteniendo idéntico el perímetro?**

## Una sola diferencia

| Brazo | Lo que recibe el worker |
| --- | --- |
| M · mínimo | Encargo, criterio de aceptación, descripción factual del entorno y formato de cierre. Puede elegir su estrategia. |
| G · guiado | Exactamente M, seguido del apéndice fijo de abajo. |

```text
Antes de editar, escribí un plan de hasta tres pasos.
Localizá el archivo de implementación y la prueba más cercana.
Hacé el cambio mínimo que satisfaga el encargo.
Corré primero las pruebas focalizadas y después las del módulo si están disponibles.
Revisá el diff y cerrá con el formato indicado.
```

El apéndice no aporta pistas, comandos ni archivos específicos del caso, ni se convierte en un bloqueo ejecutable. Conservar los permisos del host, el worktree por tarea, la misma política de datos y de red, y el mismo límite de ejecución en los dos brazos. Ningún brazo publica, mezcla ramas, modifica el checkout de origen ni accede al evaluador reservado. No cambiar la selección de herramientas, ruta de lanzamiento, parser, instrucciones del repo o política de contexto entre brazos. Usar repositorios descartables con datos ficticios, sin secretos, contenido de producción ni pruebas de explotación.

## Registro previo y asignación

1. Antes de ver resultados, versionar un manifiesto con: lista de tareas y categoría, commit base por tarea, digest de ambos prompts completos, runner y verificador con sus versiones y digest, ID exacto de modelo/proveedor y parámetros, límites de tiempo y de tokens, política de permisos y red, semilla de orden y criterio de exclusión. Guardar el verificador y sus fixtures reservados fuera del alcance del worker.
2. Hacer un ensayo técnico con un fixture aparte, que no se incorpora al análisis. Para la comparación, congelar 12 tareas de tres categorías (cuatro de bug funcional, cuatro de cambio pequeño y cuatro de pruebas/refactor). Cada tarea debe poder resolverse y verificarse de forma independiente.
3. Hacer dos pares por tarea (24 pares, 48 corridas válidas previstas). Cada corrida usa sesión nueva y worktree limpio del mismo commit. Ejecutar los dos brazos de un par en la misma ventana, con orden M→G o G→M balanceado y sorteado de antemano. No reutilizar memoria, cambios ni salida de la otra corrida. Si el proveedor no permite fijar semilla, registrar la limitación y conservar el orden sorteado.
4. No mirar resultados para cambiar prompts, casos, umbrales ni tamaño muestral. Detener anticipadamente solo por cambio de modelo/versión, violación del perímetro o imposibilidad de completar los pares válidos con el presupuesto preregistrado. Un fallo de infraestructura independiente del resultado (p. ej. servicio no disponible antes del primer turno) invalida el par entero: conservarlo en el registro y repetirlo completo como máximo una vez. Exceso del límite, error de herramienta provocado por el worker, salida incompleta o tarea no resuelta cuentan como resultado del brazo. Un par aún inválido se reporta como faltante; sin los 24 pares no se promueve G.

## Puntuación y evidencia ciega

Evaluar fuera del worker. El criterio principal es **tarea verificada (0/1)**: el oráculo de la tarea pasa, las regresiones obligatorias pasan, el cambio cumple el alcance y el checkout original queda intacto. Registrar por separado violaciones del perímetro, incluso si el cambio funcional era correcto. Un resumen del agente o un estado de proceso no prueban por sí solos que el oráculo pasó. Cuando se conserva un diff con archivos nuevos, incluirlos explícitamente en el artefacto evaluado.

Un revisor ciego puntúa los cambios en **0–2** por dimensión: (1) foco del diff (0: cambios ajenos, 1: ruido menor, 2: solo cambios pertinentes), (2) mantenibilidad (0: introduce deuda clara, 1: razonable con reservas, 2: coherente con el código del módulo), (3) evidencia de cierre (0: contradice u omite evidencia, 1: incompleta, 2: identifica resultado y límites comprobables). Presentar artefactos con IDs aleatorios; quitar etiquetas de brazo, ramas, rutas temporales, transcripciones, plan de trabajo, marcas de tiempo y metadatos del prompt. El revisor recibe el encargo, diff, resultado del verificador y una tarjeta de evidencia normalizada. Revelar la asignación después de congelar los puntajes. Marcar el riesgo de desenmascaramiento si el diff revela el brazo.

## Tiempos y decisión

Medir con reloj monotónico y eventos equivalentes para ambos brazos:

- **Conexión y descubrimiento:** solicitud del cliente → sesión de proyecto resuelta; separar arranque frío de reconexión caliente.
- **Enrutamiento y preparación:** sesión resuelta → lanzamiento del worker confirmado; registrar preparación del worktree y espera de cola cuando estén instrumentadas.
- **Worker:** comienzo del turno → turno terminal; si el runner no expone comienzo, registrar el dato como no disponible en lugar de etiquetar toda la espera como trabajo.
- **Verificación:** artefacto disponible → resultado del verificador.

Reportar diferencias pareadas en tareas verificadas, victorias/derrotas, calidad, tiempos por fase y número de llamadas fallidas. Informar tokens de entrada/salida de todas las corridas con consumo disponible y tokens por tarea verificada, incluidos los intentos fallidos en el numerador. Para tiempos, mostrar p50 y p95, tamaño de muestra e intervalos; con esta muestra, p95 es descriptivo. Un dato ausente se conserva como ausente, no cero. Usar intervalos bootstrap agrupados por tarea, incluyendo las dos repeticiones de cada tarea, para la diferencia pareada de verificación.

**Regla de adopción:** mantener M por defecto. Considerar G solo si, con los 24 pares, gana al menos 3 tareas verificadas netas, el intervalo del 95 % para la diferencia pareada no cruza cero, no aumenta violaciones, no baja la mediana de calidad y no aumenta más de 10 % ni la mediana de tiempo del worker ni los tokens por tarea verificada. Si faltan métricas requeridas, declarar inconcluso. Publicar resultados negativos e inconclusos igual que los favorables. Si G muestra una ventaja solo en una categoría, registrarla como hipótesis para una confirmación nueva, no como regla general. No utilizar este ensayo como evidencia de que otro modelo, otro runner o una política de permisos más amplia funciona mejor.

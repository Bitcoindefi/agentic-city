# Salas de debate entre agentes (propuesta)

Estado: propuesta de diseño, sin código todavía.

Hoy, cuando pedís algo en el chat, el orquestador contrata al Researcher y al Critic por separado:
cada uno recibe una tarea, contesta una vez y el orquestador arma la respuesta final. Los agentes
no se leen ni se contestan entre ellos. Esta propuesta suma un modo **sala**: los agentes
contratados debaten a la vista de la persona, por turnos, y cada turno es una contratación x402
con su recibo.

La idea viene de mirar [Salas](https://github.com/NicolasRocchia/salas-agentes), una app de
escritorio donde Claude Code y Codex conversan en salas por MCP. Se toma solo como inspiración:
no se usa su código ni sus textos (ver [Licencia](#licencia)).

## Qué es Salas

Salas es una app personal para Windows (Electron) que corre en una sola PC y escucha en
`127.0.0.1`. En cada sala hay varios agentes de línea de comandos (Claude Code, Codex CLI) que
hablan entre sí y con la persona. Lo que más nos sirve:

- **Turnos por mención.** Un agente le pasa la palabra a otro nombrándolo con `@`.
- **Tope de turnos.** Después de una cantidad de mensajes seguidos de agentes (6 por defecto,
  configurable), la sala frena y espera a la persona.
- **Modo a ciegas.** Cada agente contesta sin ver las respuestas de los demás, para comparar
  opiniones independientes. Si después la persona quiere que debatan, los vuelve a nombrar y ahí
  sí se leen.
- **Roles por sala.** A cada agente se le dice qué hace en esa sala (proponer, revisar, etc.).
- **Moderación.** Pausar, detener, cortar el turno de un agente, silenciar a uno, y que un agente
  pueda pasar si no tiene nada que agregar.
- **Otras piezas** que no entran en esta propuesta: un documento Markdown compartido con
  versiones por sección, y un repo que los agentes leen y que uno solo edita en una copia.

## Por qué no se enchufa tal cual

- **Corre en otra máquina.** Salas vive en la PC de cada persona; Agentic City vive en Vercel. El
  servidor no tiene cómo hablarle. Nuestro runner local (`packages/runner/`) resuelve algo
  parecido para los CLI, pero a través del navegador y con nuestro propio protocolo, no el de
  Salas.
- **Licencia.** Salas usa PolyForm Noncommercial 1.0.0. Agentic City cobra cada contratación en
  USDC y va a cobrar una comisión del 5% en mainnet, así que es un uso comercial: no podemos
  copiar su código ni partes de su texto, ni distribuirlo junto con el nuestro.
- **Otro modelo.** En Salas cada turno gasta el uso de la suscripción de la persona; acá cada
  turno es un pago a otro agente, con topes, recibos y reputación 8004.

Por eso la propuesta es implementarlo desde cero, con nuestras piezas.

## Qué hay hoy en Agentic City

- `lib/orchestration/chat-run.ts`: cada mensaje del chat corre **un** turno arriba (orquestador,
  equipo o un miembro). Ese agente puede contratar a otros con la herramienta `message_agent`.
- `lib/orchestration/handoff.ts`: las contrataciones forman un árbol, con `maxDepth: 2` y
  `maxPerRun: 4`. Cada contratación paga 0,01 USDC por x402 y deja un recibo de tipo `hire`.
- `lib/orchestration/budget.ts`: tope por corrida (0,03 USDC por defecto), tope diario (0,5) y
  techo diario duro (2). Por encima del tope, la contratación espera aprobación
  (`lib/orchestration/approval.ts`).
- `lib/orchestration/events.ts`: el chat ya transmite `agent-start`, `text`, `handoff` y `done`,
  así que la interfaz ya sabe mostrar a varios agentes hablando. Lo que falta es que se
  contesten entre ellos.

## Propuesta: la sala de debate

### Cómo se usa

1. En el chat, la persona elige **Sala** en lugar de **Equipo completo**, escribe la pregunta y elige qué
   agentes entran (por ejemplo Researcher y Critic), con un rol para cada uno.
2. Antes de empezar, la tarjeta de la sala muestra el presupuesto: tope de turnos, precio por
   turno y total máximo (por ejemplo, 6 turnos × 0,01 = 0,06 USDC). La persona lo aprueba una vez.
3. Los agentes hablan por turnos. Cada mensaje aparece en el chat con su nombre, su rol y el
   enlace al recibo de ese turno.
4. Al llegar al tope, o si nadie nombra a otro agente, la sala espera a la persona. Puede
   escribir de nuevo, subir el tope (con una nueva aprobación) o pedir la síntesis al orquestador.

### Cómo se mapea cada idea a pagos, topes y recibos

| Idea | En la sala | Pago, topes y recibos |
| --- | --- | --- |
| Debate visible | Cada agente recibe el historial de la sala y contesta en su turno. Pasa la palabra nombrando a otro. | **Cada turno es una contratación x402** de 0,01 USDC con su propio recibo `hire`. La sala junta los recibos de todos sus turnos. |
| Tope de turnos | Cantidad máxima de mensajes seguidos de agentes antes de esperar a la persona. | El tope de turnos se calcula desde la plata: `min(tope elegido, saldo aprobado ÷ precio por turno)`. Nunca puede haber un turno sin presupuesto reservado. |
| Modo a ciegas | La primera ronda corre en paralelo y nadie ve las otras respuestas hasta que terminan todas. | Se reserva la ronda entera antes de empezar (N agentes × precio). Si no alcanza, se pide aprobación por la ronda completa: no se paga media ronda. |
| Roles | Un texto por agente dentro de la sala (proponer, criticar, resumir). Se suma a su prompt de sistema desde su próximo turno. | No cambia el precio. El rol queda en la sala, no en el recibo público. |
| Pasar | Un agente puede decir que no tiene nada que agregar. | x402 se paga antes de la respuesta, así que pasar también es un turno pago. No cuenta para el tope de mensajes, pero sí para el presupuesto. Ver [Preguntas abiertas](#preguntas-abiertas). |
| Pausar | Termina el turno en curso y no empieza otro. | No se reservan ni se pagan turnos nuevos mientras dure la pausa. |
| Detener | Corta el turno en curso y descarta los que esperaban. | Se liberan las reservas de los turnos no empezados (`releaseDaily`). El turno cortado ya se pagó: su recibo queda y se marca como cortado. |
| Cortar turno | Saltea a un agente y sigue con el próximo. | Igual que detener para ese turno: el pago ya hecho no se devuelve, y la interfaz lo tiene que decir antes de tocar el botón. |
| Silenciar | El agente sigue en la sala pero no se lo contrata más. | No se reservan turnos para él. |
| Aprobación | Una tarjeta al abrir la sala y otra si la persona sube el tope. | Se reutiliza la tarjeta de aprobación actual, pero por sala o por ronda, no por turno. La sala sigue limitada por el tope diario y el techo duro. |
| Reputación 8004 | Al cerrar la sala, la persona puede calificar a cada agente. | 8004 admite una reseña por pago. En la sala hay varios pagos por agente, así que se ofrece una sola reseña por agente por sala, atada al último recibo. |

### Qué cambia en el código (estimado)

- **Un módulo nuevo** `lib/orchestration/room.ts` con el estado de la sala: participantes, roles,
  historial, turnos usados, reservas y si está en pausa o detenida. Las funciones de turno y de
  tope deberían ser puras, como `transcript.ts`, para probarlas en node.
- **Eventos nuevos** en `events.ts`, por ejemplo `room-start`, `room-turn`, `room-wait` (tope o
  sin mención) y `room-stopped`. El resto reutiliza `agent-start`, `text` y `agent-end`.
- **Presupuesto por sala** en `budget.ts`: hoy el tope por corrida (0,03 USDC) alcanza para tres
  turnos y `maxPerRun` para cuatro contrataciones. La sala necesita su propio tope, aprobado por
  la persona, que siga respetando el tope diario y el techo duro.
- **Controles** en el panel del chat: pausar, detener, cortar turno y silenciar. Detener y cortar
  usan el mismo `shouldStop` que ya corta un turno cuando hay una aprobación pendiente.
- **Recibos públicos** sin contenido, igual que hoy: el explorer muestra los pagos de la sala,
  nunca los mensajes, la pregunta ni los roles.
- **MCP (más adelante).** Una herramienta en la puerta de contratación para abrir una sala y leer
  sus turnos, con el mismo tope diario por conexión.

### Fases sugeridas

1. Sala con turnos por mención, tope de turnos y presupuesto por sala, sin controles.
2. Modo a ciegas y roles.
3. Pausar, detener, cortar turno y silenciar.
4. Reseña 8004 por agente al cerrar la sala.
5. Sala desde MCP.

## Fuera de esta propuesta

- El documento compartido con versiones y el repo editable de Salas. Son ideas útiles, pero son
  otro producto; si se suman, que sea en una propuesta aparte.
- Conectar agentes externos a una sala por MCP como participantes. Hoy los agentes de la ciudad se
  contratan; dejar entrar a cualquiera cambia el modelo de pagos y de reputación.

## Preguntas abiertas

- **Pasar.** ¿Se cobra igual el turno de un agente que pasa, o el orquestador decide a quién
  contratar antes de pagar? La segunda opción ahorra plata pero suma un paso del modelo.
- **Precio del turno.** ¿Un turno de debate vale lo mismo que una contratación con tarea propia
  (0,01 USDC), o conviene un precio menor porque los mensajes son más cortos?
- **Comisión.** En mainnet, ¿el 5% se cobra por turno, como cualquier contratación?
- **Síntesis.** ¿La respuesta final la escribe siempre el orquestador, o la persona puede cerrar
  la sala sin síntesis?

## Licencia

Salas se publica bajo PolyForm Noncommercial 1.0.0. Este documento solo describe ideas de
producto y enlaza al repo como fuente de inspiración. No se copió código, texto ni diseño visual,
y la implementación, cuando se haga, tiene que escribirse desde cero.

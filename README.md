# qori-api

La API de [qori.cc](https://qori.cc): cuentas, lingotes, sorteos, bingos, sala en vivo y panel de administración. Bun, Elysia, Prisma y Postgres. El sitio está en [qori-frontend](https://github.com/ChoqueCastroLD/qori-frontend).

Cómo se decide cada sorteo y cómo comprobarlo: [docs/FAIRNESS.md](docs/FAIRNESS.md).

## En local

```bash
bun install
cp .env.example .env          # una base de datos vacía basta para empezar
bun run db:deploy && bun run db:generate
bun run db:seed               # sorteos, usuarios y premios de mentira (solo local)
bun run dev
```

Las pruebas necesitan su propia base de datos, porque la vacían:

```bash
TEST_DATABASE_URL=postgresql://… bun run test
bun run typecheck
```

## Cómo está organizado

| Archivo | Qué hace |
|---|---|
| `src/app.ts` | Arma la aplicación: rutas, cabeceras, errores. `src/index.ts` la enciende y la apaga con cuidado. |
| `src/scheduler.ts` | Lo que ocurre solo: sellar y sortear, avisos, conciliación de pagos, limpieza. |
| `src/lib/draw.ts` | El corazón: sellar la lista, sortear, cancelar y devolver. Todo dentro de transacciones. |
| `src/show.ts`, `src/lib/bingo.ts`, `src/fair.ts` | Los algoritmos, puros y sin dependencias. |
| `src/lib/raffleView.ts` | Qué se puede contar y cuándo: ni ganadores ni semilla hasta que termina el show. (`/raffles/:slug/show` sí lleva el show completo desde que empieza, porque el reproductor lo necesita: quien lea esos datos se adelanta, pero la venta ya cerró.) |
| `src/lib/rafflesCache.ts` | Lo público se calcula una vez para todos: cuando empieza un sorteo, cientos piden lo mismo en el mismo segundo. |
| `src/lib/liveRaffles.ts` | Tiempo real por WebSocket: ventas, chat, reacciones, cuánta gente mira. |
| `src/lib/guess.ts` | "¿Qué letra sale?", el juego entre bola y bola del bingo. Vive en memoria: no cuesta, no da premio y no toca el sorteo. |
| `src/routes/oauth.ts`, `src/lib/capibara.ts` | Entrar con Google o con Capibara Traductor, y vincular esa cuenta a una de aquí. Solo un correo comprobado abre o une una cuenta. |
| `src/lib/looks.ts` | Cómo eligió verse cada suscriptor de Capibara (plan, marco, letra, efecto, escena). Guardamos una copia y la renovamos por detrás: ninguna página espera a Capibara. |
| `src/lib/wallet.ts` | Todo movimiento de lingotes pasa por aquí y queda en el libro. |
| `src/routes/admin/` | El panel. Cada acción sensible queda en `AdminLog`. |

## Reglas que conviene respetar

- **Los algoritmos publicados no se tocan.** Un sorteo de hace un año tiene que seguir verificándose. Para cambiar algo, una versión nueva.
- **El saldo solo cambia con `applyLedger`**, que escribe el movimiento y el saldo en la misma transacción.
- **Lo que acredita dinero es idempotente.** Un aviso de pago puede llegar dos veces.
- **Cancelar deja a cada quien como antes de entrar**: vuelve lo que gastó y se retira el lingote de regalo de esa compra.
- **Lo que lee un sorteo para después escribirlo va bajo `lockRaffle`**: compras, cierre, ediciones del panel.
- Los envíos masivos exigen `?confirm=SEND`; sin eso solo dicen a cuánta gente llegarían.
- Las migraciones suman, no rompen: la versión anterior tiene que poder seguir corriendo mientras se despliega la nueva.
- Los secretos van en variables de entorno. `.env.example` las enumera todas.

## Producción

El contenedor aplica las migraciones al arrancar y responde en `/api/health` (`drawLoopAgeSec` dice hace cuánto se revisaron los sorteos). Al recibir la señal de apagado termina lo que está haciendo antes de salir.

**Antes de desplegar**, que no haya un sorteo cerrándose: ninguno en `CLOSED` o `DRAWING`, ni en `OPEN` con cierre en la próxima media hora.

**Si una migración falla**, la base queda como estaba, pero el contenedor (y el anterior, si se reinicia) se niega a arrancar hasta que se diga qué pasó: `bunx prisma migrate resolve --rolled-back <migración>`, corregir la causa y volver a desplegar.

**Para volver a una versión anterior a diciembre de 2026** la base sirve tal cual, con un cuidado: esa versión no conoce el show número 3 y sortea con la ronda de la hora de cierre. Que no haya sorteos en `CLOSED`, y antes de cambiar:

```sql
UPDATE "Raffle" SET "showVersion" = LEAST("showVersion", 2), "fairVersion" = NULL WHERE "status" IN ('DRAFT', 'OPEN');
```

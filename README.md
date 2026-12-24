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
| `src/lib/raffleView.ts` | Qué se puede contar y cuándo: nadie ve un resultado antes de que termine el show. |
| `src/lib/liveRaffles.ts` | Tiempo real por WebSocket: ventas, chat, reacciones, cuánta gente mira. |
| `src/lib/wallet.ts` | Todo movimiento de lingotes pasa por aquí y queda en el libro. |
| `src/routes/admin/` | El panel. Cada acción sensible queda en `AdminLog`. |

## Reglas que conviene respetar

- **Los algoritmos publicados no se tocan.** Un sorteo de hace un año tiene que seguir verificándose. Para cambiar algo, una versión nueva.
- **El saldo solo cambia con `applyLedger`**, que escribe el movimiento y el saldo en la misma transacción.
- **Lo que acredita dinero es idempotente.** Un aviso de pago puede llegar dos veces.
- Los envíos masivos exigen `?confirm=SEND`; sin eso solo dicen a cuánta gente llegarían.
- Las migraciones suman, no rompen: la versión anterior tiene que poder seguir corriendo mientras se despliega la nueva.
- Los secretos van en variables de entorno. `.env.example` las enumera todas.

## Producción

El contenedor aplica las migraciones al arrancar y responde en `/api/health` (`drawLoopAgeSec` dice hace cuánto se revisaron los sorteos). Al recibir la señal de apagado termina lo que está haciendo antes de salir.

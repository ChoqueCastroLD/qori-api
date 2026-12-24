// Background work. Four independent loops, each protected against overlapping
// itself: a slow email batch must never delay a draw.
import { db } from "./db";
import { executeDraw, freezeRaffle, recoverStuckDraws, refundRaffle } from "./lib/draw";
import { reconcileTopups, expireAbandonedTopups } from "./lib/reconcile";
import { notifyCancelled, notifyClosingSoon, notifyLive, notifyOnce, notifyStartingSoon, sendResults } from "./lib/notify";
import { revealEndsAt } from "./lib/raffleView";
import { publishRafflesChanged } from "./lib/liveRaffles";

const MIN = 60_000;

// --------------------------------------------------------------- draws (2 s)

/** Close, cancel or draw whatever is due. */
export async function drawTick(): Promise<void> {
  await recoverStuckDraws();
  const due = await db.raffle.findMany({
    where: { status: "OPEN", blocked: false, closesAt: { lte: new Date() } },
    orderBy: { closesAt: "asc" },
  });
  for (const r of due) {
    try {
      const res = await freezeRaffle(r.id);
      if (res.ok) {
        console.log(`sorteo ${r.slug}: lista cerrada con ${res.count} entradas, decide la ronda drand ${res.round} (${res.drawsAt.toISOString()})`);
        publishRafflesChanged();
      } else if (res.reason === "below_minimum") {
        const refund = await refundRaffle(r.id, { due: true });
        if (!refund) continue;
        console.log(`sorteo ${r.slug}: cancelado (${res.count}/${res.minTickets}), ${refund.orders} órdenes, ${refund.lingotes} lingotes devueltos`);
        publishRafflesChanged();
        void notifyOnce(r.id, "cancelled", () => notifyCancelled(r, res.count));
      }
    } catch (e) {
      console.error(`sorteo ${r.slug}: error al cerrar`, e);
    }
  }
  const sealed = await db.raffle.findMany({ where: { status: "CLOSED", blocked: false, drandRound: { not: null } } });
  for (const r of sealed) {
    try {
      const res = await executeDraw(r.id);
      if (!res) continue; // the round isn't out yet
      console.log(`sorteo ${r.slug}: sorteado con la ronda ${res.drandRound}`);
      void notifyOnce(r.id, "live", () => notifyLive(r));
    } catch (e) {
      console.error(`sorteo ${r.slug}: error al sortear, se reintenta`, e);
    }
  }
}

// -------------------------------------------------------- notifications (20 s)

/** Results older than this are stale news: mark them done without sending. */
const RESULTS_MAX_AGE_MS = 6 * 60 * MIN;

export async function notifyTick(now = Date.now()): Promise<void> {
  const opening = await db.raffle.findMany({
    where: { status: "OPEN", blocked: false, closesAt: { gt: new Date(now), lte: new Date(now + 60 * MIN) } },
  });
  for (const r of opening) {
    const left = (r.closesAt!.getTime() - now) / MIN;
    if (left <= 6) await notifyOnce(r.id, "starting-5m", () => notifyStartingSoon(r));
    // Too close to the "starting now" one to be worth a second email.
    else if (left >= 20) await notifyOnce(r.id, "closing-1h", () => notifyClosingSoon(r, left));
  }

  // Only raffles whose results haven't been handled, newest first.
  const drawn = await db.raffle.findMany({
    where: { status: "DRAWN", legacy: false, drawnAt: { gt: new Date(now - 3 * 24 * 60 * MIN) } },
    orderBy: { drawnAt: "desc" },
    take: 50,
    include: { bingoGame: { select: { endsAt: true } }, show: { select: { startsAt: true, endsAt: true } } },
  });
  for (const r of drawn) {
    const told = (revealEndsAt(r) ?? r.drawnAt!).getTime();
    if (now < told + 20_000) continue; // the show is still on: no spoilers
    await notifyOnce(r.id, "results", async () => {
      if (now - told > RESULTS_MAX_AGE_MS) return;
      await sendResults(r.id);
    });
  }
}

// ------------------------------------------------------- housekeeping (1 h)

export async function housekeeping(now = Date.now()): Promise<void> {
  const [sessions, codes, topups] = await Promise.all([
    db.session.deleteMany({ where: { expiresAt: { lt: new Date(now) } } }),
    db.emailVerification.deleteMany({ where: { expiresAt: { lt: new Date(now - 24 * 60 * MIN) } } }),
    expireAbandonedTopups(now),
  ]);
  if (sessions.count || codes.count || topups) console.log(`limpieza: ${sessions.count} sesiones vencidas, ${codes.count} códigos, ${topups} recargas abandonadas`);
}

// ------------------------------------------------------------------ runner

const lastRun = new Map<string, number>();
/** Seconds since the draw loop last finished, for the health check. */
export const drawLoopAge = (): number | null => { const t = lastRun.get("draw"); return t ? Math.round((Date.now() - t) / 1000) : null; };

function loop(name: string, everyMs: number, fn: () => Promise<unknown>): () => Promise<void> {
  let current: Promise<unknown> | null = null;
  let stopped = false;
  const run = () => {
    if (current || stopped) return; // never overlap with itself
    current = fn()
      .catch((e) => console.error(`tarea ${name} falló`, e))
      .finally(() => { lastRun.set(name, Date.now()); current = null; });
  };
  run();
  const id = setInterval(run, everyMs);
  return async () => { stopped = true; clearInterval(id); await current; };
}

/** Start every loop. Returns a function that stops them and waits for the work
 * in flight, so a deploy never interrupts a draw or a payment half-way. */
export function startScheduler(): () => Promise<void> {
  if (process.env.DISABLE_SCHEDULER === "1") {
    console.log("planificador deshabilitado (DISABLE_SCHEDULER=1)");
    return async () => {};
  }
  const stops = [
    loop("draw", 2_000, drawTick),
    loop("notify", 20_000, () => notifyTick()),
    loop("payments", 3 * MIN, reconcileTopups),
    loop("housekeeping", 60 * MIN, () => housekeeping()),
  ];
  console.log("planificador activo");
  return async () => { await Promise.all(stops.map((s) => s())); };
}

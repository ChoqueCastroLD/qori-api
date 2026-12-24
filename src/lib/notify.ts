// Raffle lifecycle notifications (email + push), for tickets and bingo alike.
import type { Raffle } from "@prisma/client";
import { db } from "../db";
import { closingSoonEmail, prizeClaimEmail, raffleCancelledEmail, resultsEmail, sendBatch, sendEmail, startingSoonEmail, type Outgoing } from "./email";
import { newClaimCode } from "./claim";
import { push } from "./push";
import { splitOwners } from "./notifyMath";
import type { BingoCols } from "./bingo";
import type { Show } from "../show";

export interface Person { id: string; email: string; }

/** Everyone holding at least one ticket or card. */
export async function participants(raffle: Pick<Raffle, "id" | "kind">): Promise<Person[]> {
  const where = raffle.kind === "BINGO"
    ? { bingoCards: { some: { raffleId: raffle.id } } }
    : { tickets: { some: { raffleId: raffle.id } } };
  return db.user.findMany({ where, select: { id: true, email: true } });
}

/** Run `fn` once per (raffle, kind); returns false if it was already done. */
export async function notifyOnce(raffleId: string, kind: string, fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await db.notificationLog.create({ data: { raffleId, kind } });
  } catch {
    return false; // unique violation: already sent
  }
  await fn().catch((e) => console.error(`aviso ${kind} de ${raffleId} falló`, e));
  return true;
}

/** The date moved: the reminders already sent were for the old one. */
export async function forgetReminders(raffleId: string): Promise<void> {
  await db.notificationLog.deleteMany({ where: { raffleId, kind: { in: ["closing-1h", "starting-5m"] } } });
}

const page = (r: { slug: string }) => `/sorteos/${r.slug}`;
/** Where to watch it: a bingo has its own hall, open from before it starts. */
const seat = (r: { slug: string; kind: string }) => (r.kind === "BINGO" ? `/bingo/${r.slug}` : page(r));
const toAll = (people: Person[], mail: { subject: string; html: string }): Outgoing[] => people.map((p) => ({ to: p.email, ...mail }));

export async function notifyClosingSoon(r: Raffle, minutesLeft: number): Promise<void> {
  await sendBatch(toAll(await participants(r), closingSoonEmail(r, minutesLeft)));
}

export async function notifyStartingSoon(r: Raffle): Promise<void> {
  const people = await participants(r);
  await push(people.map((p) => p.id), {
    ...(r.kind === "BINGO" ? { title: "Tu bingo empieza en 5 minutos", body: `${r.title}. La sala ya está abierta: ven a tu asiento.` } : { title: "Tu sorteo empieza en 5 minutos", body: `${r.title}. Entra y déjalo abierto: arranca solo.` }),
    url: seat(r), image: r.images[0] ?? null, tag: `raffle-${r.slug}`,
  }, 600);
  await sendBatch(toAll(people, startingSoonEmail(r)));
}

/** The moment it goes live. Push only: an email would arrive too late. */
export async function notifyLive(r: Raffle): Promise<void> {
  const people = await participants(r);
  await push(people.map((p) => p.id), {
    title: "En vivo ahora", body: `${r.title} acaba de empezar.`,
    url: seat(r), image: r.images[0] ?? null, tag: `raffle-${r.slug}`,
  }, 600);
}

export async function notifyCancelled(r: Raffle, sold: number): Promise<void> {
  const [orders, open] = await Promise.all([
    db.order.groupBy({ by: ["userId"], where: { raffleId: r.id, status: "REFUNDED" }, _sum: { costLingotes: true, bonusLingotes: true } }),
    db.raffle.findMany({ where: { status: "OPEN", blocked: false, legacy: false, closesAt: { gt: new Date() } }, orderBy: { closesAt: "asc" }, take: 3, select: { title: true, slug: true, ticketPrice: true } }),
  ]);
  const refunded = new Map(orders.map((o) => [o.userId, o._sum]));
  const people = await participants(r);
  await sendBatch(people.map((p) => ({
    to: p.email,
    ...raffleCancelledEmail({
      title: r.title, refunded: refunded.get(p.id)?.costLingotes ?? 0, bonus: refunded.get(p.id)?.bonusLingotes ?? 0, sold, min: r.minTickets, kind: r.kind,
      open: open.map((o) => ({ title: o.title, slug: o.slug, free: o.ticketPrice === 0 })),
    }),
  })));
  await push(people.map((p) => p.id), { title: "Sorteo cancelado", body: `${r.title} ${sold < r.minTickets ? "no llegó al mínimo" : "no se hará"}.${r.ticketPrice > 0 ? " Tus lingotes ya volvieron a tu saldo." : ""}`, url: "/sorteos", tag: `raffle-${r.slug}` });
}

/**
 * Once the reveal is over: tell each winner how to claim, and everyone else how
 * close they got ("closeness" is something they can check in the replay).
 */
export async function sendResults(raffleId: string): Promise<void> {
  const raffle = await db.raffle.findUnique({ where: { id: raffleId } });
  if (!raffle || raffle.status !== "DRAWN" || raffle.legacy) return;
  const { winners, others } = raffle.kind === "BINGO" ? await bingoResults(raffle) : await showResults(raffle);

  for (const w of winners) {
    // Someone may already have been paid (the owner is quick): don't ask them
    // to claim a prize they have in their pocket.
    if (w.delivered || !w.email) continue;
    const ok = await sendEmail({ to: w.email, ...prizeClaimEmail({ title: raffle.title, slug: raffle.slug, detail: w.detail, valueCents: w.valueCents, codes: w.codes }) });
    if (ok) await w.markNotified();
    await push([w.userId], { title: "Ganaste", body: `${raffle.title}. Entra para reclamar tu premio.`, url: "/cuenta?tab=premios", image: raffle.images[0] ?? null, tag: `win-${raffle.slug}` }, 24 * 3600);
  }
  const names = [...new Set(winners.map((w) => w.name))];
  await sendBatch(others.map((o) => ({ to: o.email, ...resultsEmail({ title: raffle.title, slug: raffle.slug, kind: raffle.kind, winners: names, close: o.close }) })));
}

interface Results {
  winners: { userId: string; email: string | null; name: string; detail: string; valueCents: number; codes: string[]; delivered: boolean; markNotified: () => Promise<unknown> }[];
  others: { email: string; close: string }[];
}

async function showResults(raffle: Raffle): Promise<Results> {
  const [drawn, tickets, rows] = await Promise.all([
    db.drawShow.findUnique({ where: { raffleId: raffle.id } }),
    db.ticket.findMany({ where: { raffleId: raffle.id }, orderBy: { number: "asc" }, select: { ownerId: true, owner: { select: { email: true } } } }),
    db.winner.findMany({ where: { raffleId: raffle.id, userId: { not: null } }, orderBy: { position: "asc" }, include: { ticket: { select: { number: true } }, user: { select: { email: true, nickname: true, username: true } } } }),
  ]);
  const winners = await Promise.all(rows.map(async (w) => {
    const code = w.claimCode ?? (await newClaimCode());
    return {
      userId: w.userId!, email: w.user?.email ?? null, name: w.user?.nickname ?? w.user?.username ?? `Ticket #${w.ticket.number}`,
      detail: `Tu ticket #${w.ticket.number}`, valueCents: raffle.winnersCount > 1 ? 0 : raffle.prizeValue, codes: [code], delivered: w.prizeStatus === "DELIVERED",
      markNotified: () => db.winner.update({ where: { id: w.id }, data: { notifiedAt: new Date(), claimCode: code } }),
    };
  }));
  const show = drawn?.stages as unknown as Show | undefined;
  const others = splitOwners(show, tickets).map((o) => ({
    email: o.email,
    close: o.places <= 1 ? "Tu ticket cayó justo antes del final: estuviste a un lugar de ganar." : `Tu mejor ticket quedó a ${o.places} lugares de ganar.`,
  }));
  return { winners, others };
}

async function bingoResults(raffle: Raffle): Promise<Results> {
  const [game, cards, wins] = await Promise.all([
    db.bingoGame.findUnique({ where: { raffleId: raffle.id } }),
    db.bingoCard.findMany({ where: { raffleId: raffle.id }, select: { ownerId: true, cols: true, owner: { select: { email: true } } } }),
    db.bingoWin.findMany({ where: { raffleId: raffle.id }, orderBy: { position: "asc" }, include: { card: { select: { seq: true } }, user: { select: { id: true, email: true, nickname: true, username: true } } } }),
  ]);
  // A player can win with several cards: one email with the sum and every code.
  const byUser = new Map<string, typeof wins>();
  for (const w of wins) if (w.userId) byUser.set(w.userId, [...(byUser.get(w.userId) ?? []), w]);
  const winners = [...byUser].map(([userId, ws]) => ({
    userId, email: ws[0].user?.email ?? null, name: ws[0].user?.nickname ?? ws[0].user?.username ?? "Ganador",
    detail: ws.length > 1 ? `Tus tarjetas ${ws.map((w) => w.card.seq).join(" y ")}` : `Tu tarjeta ${ws[0].card.seq}`,
    valueCents: ws.reduce((s, w) => s + w.shareUsd, 0),
    codes: ws.map((w) => w.claimCode).filter((c): c is string => !!c),
    delivered: ws.every((w) => w.prizeStatus === "DELIVERED"),
    markNotified: () => db.bingoWin.updateMany({ where: { id: { in: ws.map((w) => w.id) } }, data: { notifiedAt: new Date() } }),
  }));

  const others: Results["others"] = [];
  if (game?.endsAt) {
    const total = Math.round((game.endsAt.getTime() - game.startsAt.getTime()) / (game.intervalSec * 1000));
    const out = new Set(game.ballOrder.slice(0, total));
    const missing = new Map<string, { email: string; n: number }>();
    for (const c of cards) {
      if (byUser.has(c.ownerId)) continue;
      const cols = c.cols as unknown as BingoCols;
      const n = [...cols.B, ...cols.I, ...cols.N, ...cols.G, ...cols.O].filter((x) => !out.has(x)).length;
      const cur = missing.get(c.ownerId);
      if (!cur || n < cur.n) missing.set(c.ownerId, { email: c.owner.email, n });
    }
    for (const m of missing.values()) others.push({ email: m.email, close: m.n === 1 ? "Te quedaste a un solo número de llenar tu tarjeta." : `A tu mejor tarjeta le faltaron ${m.n} números.` });
  }
  return { winners, others };
}

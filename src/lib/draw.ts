// The draw engine. A raffle moves OPEN -> CLOSED -> DRAWING -> DRAWN:
//
//   OPEN     selling.
//   CLOSED   the participant list is sealed: its root is published and the
//            drand round that will decide the result is fixed. That round has
//            NOT been emitted yet, so nobody (us included) can shape the list
//            around a known result.
//   DRAWING  this process is computing the result (seconds).
//   DRAWN    result stored, seed revealed, the show/reveal is on its way.
//
// Every step is an atomic claim, so two schedulers or an admin click can race
// without drawing twice, and any failure puts the raffle back where the next
// tick can retry it. A raffle can never be left stuck.
import type { Prisma, Raffle } from "@prisma/client";
import { db } from "../db";
import { applyLedger } from "./wallet";
import { hmacSha256Hex, sha256Hex } from "../fair";
import { generateShowFor, type GameType } from "../show";
import { publishDrawStart } from "./liveRaffles";
import { newClaimCode } from "./claim";
import { ballOrder, findWinners, colsToCard, type BingoCols } from "./bingo";
import { fetchRound, roundAfter, timeOfRound } from "./drand";
import { LEAD_IN_MS, showDurationMs } from "./showTiming";
import { bustRafflesCache } from "./rafflesCache";

type Tx = Prisma.TransactionClient;

/** Money movements over many orders need more than Prisma's default 5 s. */
const LONG_TX = { maxWait: 15_000, timeout: 120_000 };

export const FAIR_VERSION = 2;

/**
 * Lock a raffle row for the rest of the transaction and return its CURRENT
 * state. Every writer (buy, edit card, freeze, refund) goes through this, so
 * whoever comes second sees what the first one did.
 */
export async function lockRaffle(tx: Tx, where: { id: string } | { slug: string }): Promise<Raffle | null> {
  const rows = "id" in where
    ? await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Raffle" WHERE "id" = ${where.id} FOR UPDATE`
    : await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Raffle" WHERE "slug" = ${where.slug} FOR UPDATE`;
  return rows[0] ? tx.raffle.findUnique({ where: { id: rows[0].id } }) : null;
}

// ---------------------------------------------------------------- roots

/** Root of a ticket list: sha256("number:ownerId|number:ownerId|..."). */
export function ticketsRoot(tickets: { number: number; ownerId: string | null }[]): Promise<string> {
  return sha256Hex(tickets.map((t) => `${t.number}:${t.ownerId ?? ""}`).join("|"));
}

/** Root of a bingo card set: sha256("seq:key:ownerId|..."). */
export function cardsRoot(cards: { seq: number; key: string; ownerId: string }[]): Promise<string> {
  return sha256Hex(cards.map((c) => `${c.seq}:${c.key}:${c.ownerId}`).join("|"));
}

async function computeRoot(tx: Tx, raffle: Pick<Raffle, "id" | "kind">): Promise<{ root: string; count: number }> {
  if (raffle.kind === "BINGO") {
    const cards = await tx.bingoCard.findMany({ where: { raffleId: raffle.id }, orderBy: { seq: "asc" }, select: { seq: true, key: true, ownerId: true } });
    return { root: await cardsRoot(cards), count: cards.length };
  }
  const tickets = await tx.ticket.findMany({ where: { raffleId: raffle.id }, orderBy: { number: "asc" }, select: { number: true, ownerId: true } });
  return { root: await ticketsRoot(tickets), count: tickets.length };
}

/** Entries sold so far (tickets or bingo cards). */
export function soldCount(client: Tx | typeof db, raffle: Pick<Raffle, "id" | "kind">): Promise<number> {
  return raffle.kind === "BINGO"
    ? client.bingoCard.count({ where: { raffleId: raffle.id } })
    : client.ticket.count({ where: { raffleId: raffle.id } });
}

// ---------------------------------------------------------------- 1. freeze

export type FreezeResult =
  | { ok: true; round: number; drawsAt: Date; count: number }
  | { ok: false; reason: "not_open" | "not_due" | "below_minimum" | "blocked"; count: number; minTickets: number };

/** A cancellation can still cross with somebody buying elsewhere (who also pays
 * the person who invited them). Postgres then undoes one of the two completely:
 * do it again from the start. */
async function again<T>(fn: () => Promise<T>, tries = 3): Promise<T> {
  try { return await fn(); } catch (e: any) {
    if (tries <= 1 || !(e?.code === "P2034" || /deadlock detected|40P01/.test(String(e?.message)))) throw e;
    await new Promise((go) => setTimeout(go, 100 + Math.random() * 300));
    return again(fn, tries - 1);
  }
}

/** Still time to sell. Asked again under the lock: the admin may have moved the
 * date while the scheduler was busy with another raffle. */
const notDue = (r: Pick<Raffle, "closesAt">) => !r.closesAt || r.closesAt.getTime() > Date.now();

/**
 * Seal the participant list and commit to the drand round that will decide it:
 * the first one emitted after this instant.
 */
export async function freezeRaffle(raffleId: string, opts: { manual?: boolean } = {}): Promise<FreezeResult> {
  const res = await db.$transaction(async (tx): Promise<FreezeResult> => {
    const raffle = await lockRaffle(tx, { id: raffleId });
    if (!raffle || raffle.status !== "OPEN") return { ok: false, reason: "not_open", count: 0, minTickets: raffle?.minTickets ?? 0 };
    if (raffle.blocked) return { ok: false, reason: "blocked", count: 0, minTickets: raffle.minTickets };
    if (!opts.manual && notDue(raffle)) return { ok: false, reason: "not_due", count: 0, minTickets: raffle.minTickets };
    const { root, count } = await computeRoot(tx, raffle);
    // An empty raffle can't have a winner even when its minimum is 0.
    if (count < Math.max(1, raffle.minTickets)) return { ok: false, reason: "below_minimum", count, minTickets: raffle.minTickets };

    const frozenAt = new Date();
    const round = roundAfter(frozenAt.getTime());
    await tx.raffle.update({
      where: { id: raffleId },
      data: {
        status: "CLOSED",
        ticketsRoot: root,
        drandRound: BigInt(round),
        fairVersion: FAIR_VERSION,
        frozenAt,
        // A manual early draw closes the sale now; keep the public clock honest.
        ...(opts.manual && (!raffle.closesAt || raffle.closesAt > frozenAt) ? { closesAt: frozenAt } : {}),
      },
    });
    return { ok: true, round, drawsAt: new Date(timeOfRound(round)), count };
  }, LONG_TX);
  if (res.ok) bustRafflesCache();
  return res;
}

// ---------------------------------------------------------------- 2. draw

export interface DrawResult {
  winners: { position: number; number: number }[];
  publicEntropy: string;
  digest: string;
  drandRound: number;
}

/**
 * Draw a sealed raffle. Returns null when it isn't this call's turn: the drand
 * round hasn't been emitted yet, or someone else already claimed it.
 */
export async function executeDraw(raffleId: string): Promise<DrawResult | null> {
  const sealed = await db.raffle.findUnique({ where: { id: raffleId } });
  if (!sealed || sealed.status !== "CLOSED" || sealed.drandRound == null || !sealed.ticketsRoot || !sealed.serverSeed) return null;
  const drand = await fetchRound(Number(sealed.drandRound));
  if (!drand) return null; // not emitted yet (or relays unreachable): retry next tick

  const claim = await db.raffle.updateMany({ where: { id: raffleId, status: "CLOSED" }, data: { status: "DRAWING" } });
  if (claim.count === 0) return null;
  try {
    const raffle = await db.raffle.findUniqueOrThrow({ where: { id: raffleId } });
    // The list was sealed; prove it hasn't moved before deciding anything.
    const { root } = await computeRoot(db, raffle);
    if (root !== raffle.ticketsRoot) throw new Error("participant list changed after it was sealed");

    const publicEntropy = `${drand.round}:${drand.randomness}:${raffle.ticketsRoot}`;
    const digest = await hmacSha256Hex(raffle.serverSeed!, publicEntropy);
    const settle = { drandValue: drand.randomness, drawDigest: digest };
    const winners = raffle.kind === "BINGO" ? await settleBingo(raffle, digest, settle) : await settleShow(raffle, digest, settle);
    bustRafflesCache();
    publishDrawStart(raffle.slug);
    return { winners, publicEntropy, digest, drandRound: drand.round };
  } catch (e) {
    // Put it back so the next tick retries; nothing was committed.
    await db.raffle.updateMany({ where: { id: raffleId, status: "DRAWING" }, data: { status: "CLOSED" } }).catch(() => {});
    throw e;
  }
}

type Settle = { drandValue: string; drawDigest: string };

async function claimCodes(n: number): Promise<string[]> {
  const codes = new Set<string>();
  while (codes.size < n) codes.add(await newClaimCode());
  return [...codes];
}

async function settleShow(raffle: Raffle, digest: string, settle: Settle) {
  const tickets = await db.ticket.findMany({ where: { raffleId: raffle.id }, orderBy: { number: "asc" }, select: { id: true, number: true, ownerId: true } });
  const show = generateShowFor(raffle.showVersion, {
    digest,
    ticketCount: tickets.length,
    winnersCount: raffle.winnersCount,
    games: (raffle.games as GameType[]) ?? [],
    finale: (raffle.finale as GameType) ?? null,
  });
  const winners = show.winners.map((idx) => tickets[idx]);
  const codes = await claimCodes(winners.length);
  // A short head start, so everybody sees the show from its first frame.
  const startsAt = new Date(Date.now() + LEAD_IN_MS);
  const endsAt = new Date(startsAt.getTime() + showDurationMs(show));

  await db.$transaction(async (tx) => {
    await tx.raffle.update({ where: { id: raffle.id }, data: { status: "DRAWN", drawnAt: new Date(), ...settle } });
    await tx.winner.createMany({
      data: winners.map((w, i) => ({ raffleId: raffle.id, ticketId: w.id, userId: w.ownerId, position: i + 1, claimCode: codes[i] })),
    });
    const show_ = show as unknown as Prisma.InputJsonValue;
    await tx.drawShow.upsert({
      where: { raffleId: raffle.id },
      update: { stages: show_, startsAt, endsAt },
      create: { raffleId: raffle.id, stages: show_, startsAt, endsAt },
    });
  }, LONG_TX);
  return winners.map((w, i) => ({ position: i + 1, number: w.number }));
}

/** Seconds between balls, clamped so a game can't be instant or endless. */
export const bingoInterval = (sec: number | null | undefined) => Math.min(60, Math.max(6, sec ?? 18));

/** Split a prize in cents; the odd cents go to the first winners so it adds up. */
export function splitPrize(cents: number, n: number): number[] {
  const base = Math.floor(cents / n);
  const rest = cents - base * n;
  return Array.from({ length: n }, (_, i) => base + (i < rest ? 1 : 0));
}

async function settleBingo(raffle: Raffle, digest: string, settle: Settle) {
  const cards = await db.bingoCard.findMany({ where: { raffleId: raffle.id }, orderBy: { seq: "asc" }, select: { id: true, seq: true, ownerId: true, cols: true } });
  const order = ballOrder(digest);
  const { winners, winningBallIndex } = findWinners(cards.map((c) => ({ ...c, card: colsToCard(c.cols as unknown as BingoCols) })), order);
  const shares = splitPrize(raffle.prizeValue, winners.length);
  const codes = await claimCodes(winners.length);

  const intervalSec = bingoInterval(raffle.bingoIntervalSec);
  const startsAt = new Date();
  const endsAt = new Date(startsAt.getTime() + (winningBallIndex + 1) * intervalSec * 1000);

  await db.$transaction(async (tx) => {
    await tx.raffle.update({ where: { id: raffle.id }, data: { status: "DRAWN", drawnAt: new Date(), ...settle } });
    await tx.bingoWin.createMany({
      data: winners.map((w, i) => ({ raffleId: raffle.id, cardId: w.id, userId: w.ownerId, position: i + 1, shareUsd: shares[i], claimCode: codes[i] })),
    });
    await tx.bingoGame.upsert({
      where: { raffleId: raffle.id },
      update: { ballOrder: order, intervalSec, startsAt, endsAt },
      create: { raffleId: raffle.id, ballOrder: order, intervalSec, startsAt, endsAt },
    });
  }, LONG_TX);
  return winners.map((w, i) => ({ position: i + 1, number: w.seq }));
}

// ---------------------------------------------------------------- recovery

/**
 * Put back raffles whose draw died half-way (a crash or a deploy at the worst
 * moment). Drawing takes seconds, so anything older than a minute is orphaned.
 * One that never got its drand round (the release before December 2026 fixed it
 * later) has to be sealed again, so it goes back a step further.
 */
export async function recoverStuckDraws(olderThanMs = 60_000): Promise<number> {
  const orphan = { status: "DRAWING", drawnAt: null, updatedAt: { lt: new Date(Date.now() - olderThanMs) } } as const;
  const unsealed = await db.raffle.updateMany({ where: { ...orphan, drandRound: null }, data: { status: "OPEN" } });
  const sealed = await db.raffle.updateMany({ where: orphan, data: { status: "CLOSED" } });
  return unsealed.count + sealed.count;
}

// ---------------------------------------------------------------- refund

/**
 * Cancel a raffle and leave everybody as they were before entering: the
 * lingotes they spent come back, and the ones we gave them for that purchase go
 * (docs/SCOPE.md). Otherwise buying into raffles that won't make it would mint
 * lingotes out of nothing. Both movements show in the wallet.
 *
 * The status change is the claim: a second call (another tick, an impatient
 * admin) finds it already CANCELLED and does nothing. Returns null when there
 * was nothing to cancel. `due`: only if its closing time really passed.
 */
export async function refundRaffle(raffleId: string, opts: { due?: boolean } = {}): Promise<{ orders: number; lingotes: number } | null> {
  const res = await again(() => db.$transaction(async (tx) => {
    const raffle = await lockRaffle(tx, { id: raffleId });
    if (!raffle || raffle.status === "CANCELLED" || raffle.status === "DRAWN" || raffle.status === "DRAWING") return null;
    if (opts.due && notDue(raffle)) return null;
    await tx.raffle.update({ where: { id: raffleId }, data: { status: "CANCELLED" } });
    // All these balances are about to change. Always taken in the same order, two
    // cancellations with people in common can't end up waiting for each other.
    await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" IN (SELECT "userId" FROM "Order" WHERE "raffleId" = ${raffleId} AND "status" = 'CONFIRMED') ORDER BY "id" FOR UPDATE`;
    const orders = await tx.order.findMany({ where: { raffleId, status: "CONFIRMED" }, orderBy: { createdAt: "asc" } });
    let lingotes = 0;
    for (const o of orders) {
      // Free entries have nothing to give back: no zero-lingote noise in the wallet.
      if (o.costLingotes > 0) {
        await applyLedger(tx, {
          userId: o.userId, amount: o.costLingotes, type: "REFUND",
          refType: "order", refId: o.id, memo: `Reembolso: ${raffle.title} cancelado`,
        });
        lingotes += o.costLingotes;
        // Never overdraws: an entry costs at least the lingote it gives.
        if (o.bonusLingotes > 0) {
          await applyLedger(tx, {
            userId: o.userId, amount: -Math.min(o.bonusLingotes, o.costLingotes), type: "TICKET_BONUS",
            refType: "order", refId: o.id, memo: `Regalo de esa compra: ${raffle.title} cancelado`,
          });
        }
      }
    }
    await tx.order.updateMany({ where: { raffleId, status: "CONFIRMED" }, data: { status: "REFUNDED" } });
    return { orders: orders.length, lingotes };
  }, LONG_TX));
  if (res) bustRafflesCache();
  return res;
}

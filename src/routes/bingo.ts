import { Elysia, t } from "elysia";
import type { User } from "@prisma/client";
import { db } from "../db";
import { applyLedger, InsufficientFundsError } from "../lib/wallet";
import { withUser } from "./auth";
import { REQUEST_ID } from "./buy";
import { suertudoSet } from "../lib/suertudo";
import { publishSold, roomSize } from "../lib/liveRaffles";
import { bustRafflesCache } from "../lib/rafflesCache";
import { lockRaffle } from "../lib/draw";
import { limited, LIMITS } from "../lib/rateLimit";
import { randomFloat } from "../lib/random";
import { payReferral } from "../lib/referrals";
import { sendEmail, purchaseEmail } from "../lib/email";
import { cleanText, maskOffensive } from "../lib/chatFilter";
import { countBots } from "../lib/testbots";
import { guessState } from "../lib/guess";
import { ballOf, ballsOut, bingoSnapshot, bustBingo, intervalOf, progressAt, timelineOf } from "../lib/bingoLive";
import { generateCard, cardToCols, colsToCard, cardKey, colsKey, validateCols, type BingoCols } from "../lib/bingo";

function requireUser(user: User | null, set: any): user is User {
  if (!user) { set.status = 401; return false; }
  return true;
}

// Players can pick/edit/regenerate their cards until this long before the draw.
const EDIT_LOCK_MS = 5 * 60 * 1000;
function editWindowOpen(status: string, closesAt: Date | null): boolean {
  return status === "OPEN" && !(closesAt && Date.now() > closesAt.getTime() - EDIT_LOCK_MS);
}
const editableUntilOf = (closesAt: Date | null) => (closesAt ? new Date(closesAt.getTime() - EDIT_LOCK_MS).toISOString() : null);

// Viewer tracking: polling the state doubles as a heartbeat. "Watching now" is
// whoever holds a socket in the room or was seen in the last 20 s; the row count
// is the historical "X people watched this". Writes are throttled per viewer.
const VIEWER_LIVE_MS = 20_000;
const VIEWER_WRITE_THROTTLE_MS = 10_000;
const viewerLastWrite = new Map<string, number>();
const viewerCounts = new Map<string, { at: number; live: number; total: number }>();

async function trackViewer(raffleId: string, viewerKey: string | null): Promise<void> {
  if (!viewerKey) return;
  const key = `${raffleId}:${viewerKey}`;
  const now = Date.now();
  if (now - (viewerLastWrite.get(key) ?? 0) < VIEWER_WRITE_THROTTLE_MS) return;
  viewerLastWrite.set(key, now);
  if (viewerLastWrite.size > 20_000) for (const [k, v] of viewerLastWrite) if (now - v > 60_000) viewerLastWrite.delete(k);
  await db.bingoViewer.upsert({
    where: { raffleId_viewerKey: { raffleId, viewerKey } },
    update: { lastSeen: new Date() },
    create: { raffleId, viewerKey },
  }).catch(() => {});
}

async function viewersOf(raffleId: string, slug: string): Promise<{ live: number; total: number }> {
  const hit = viewerCounts.get(raffleId);
  let v = hit;
  if (!v || Date.now() - v.at > 3000) {
    const [live, total] = await Promise.all([
      db.bingoViewer.count({ where: { raffleId, lastSeen: { gt: new Date(Date.now() - VIEWER_LIVE_MS) } } }),
      db.bingoViewer.count({ where: { raffleId } }),
    ]);
    v = { at: Date.now(), live, total };
    viewerCounts.set(raffleId, v);
  }
  return { live: Math.max(v.live, roomSize(slug)), total: Math.max(v.total, v.live) };
}

/** `count` random cards whose number sets are all new (vs `taken` + each other). */
export function freshCards(count: number, taken: Set<string>): { cols: BingoCols; key: string }[] {
  const out: { cols: BingoCols; key: string }[] = [];
  while (out.length < count) {
    let made = false;
    for (let attempt = 0; attempt < 200 && !made; attempt++) {
      const card = generateCard(randomFloat);
      const key = cardKey(card);
      if (taken.has(key)) continue;
      taken.add(key);
      out.push({ cols: cardToCols(card), key });
      made = true;
    }
    if (!made) throw new Error("could_not_assign");
  }
  return out;
}

const KNOWN = ["raffle_not_found", "raffle_not_open", "raffle_blocked", "sold_out", "per_user_limit", "requires_paid_user", "could_not_assign"];

export const bingo = new Elysia({ name: "bingo" })
  .use(withUser)

  // --- Buy cards. They are assigned at random and unique immediately, so the
  // buyer is already playing; choosing numbers is optional and comes after. ---
  .post(
    "/raffles/:slug/bingo/buy",
    async ({ user, params, body, set }) => {
      if (!requireUser(user, set)) return { error: "unauthenticated" };
      if (limited(`buy:${user.id}`, LIMITS.buyPerUser)) { set.status = 429; return { error: "too_fast" }; }
      const quantity = body.quantity;
      void db.user.update({ where: { id: user.id }, data: { buyAttempts: { increment: 1 } } }).catch(() => {});
      if (user.canBuy === false) { set.status = 403; return { error: "buy_disabled" }; }

      try {
        const result = await db.$transaction(async (tx) => {
          const raffle = await lockRaffle(tx, { slug: params.slug });
          if (!raffle || raffle.kind !== "BINGO") throw new Error("raffle_not_found");
          const done = body.requestId ? await tx.order.findUnique({ where: { userId_requestId: { userId: user.id, requestId: body.requestId } }, include: { bingoCards: { select: { seq: true } } } }) : null;
          if (done) return { repeated: true as const, orderId: done.id, seqs: done.bingoCards.map((x) => x.seq).sort((a, b) => a - b) };
          if (raffle.blocked) throw new Error("raffle_blocked");
          if (raffle.status !== "OPEN" || (raffle.closesAt && raffle.closesAt.getTime() <= Date.now())) throw new Error("raffle_not_open");

          // A rehearsal with synthetic players is for admins only.
          if (user.role !== "ADMIN" && (await countBots(tx, raffle.id)) > 0) throw new Error("raffle_not_open");

          const existing = await tx.bingoCard.findMany({ where: { raffleId: raffle.id }, select: { key: true, seq: true, ownerId: true } });
          if (existing.length + quantity > raffle.totalTickets) throw new Error("sold_out");
          const mine = existing.filter((c) => c.ownerId === user.id).length;
          if (raffle.maxTicketsPerUser && mine + quantity > raffle.maxTicketsPerUser) throw new Error("per_user_limit");
          if (raffle.paidOnly && (await tx.topUp.count({ where: { userId: user.id, status: "PAID" } })) === 0) throw new Error("requires_paid_user");

          const cost = raffle.ticketPrice * quantity;
          const bonus = raffle.ticketPrice > 0 ? quantity : 0;
          const order = await tx.order.create({ data: { raffleId: raffle.id, userId: user.id, quantity, costLingotes: cost, bonusLingotes: bonus, requestId: body.requestId } });
          if (cost > 0) {
            await applyLedger(tx, {
              userId: user.id, amount: -cost, type: "TICKET_SPEND", refType: "order", refId: order.id,
              memo: `${quantity} tarjeta${quantity > 1 ? "s" : ""} de ${raffle.title}`,
            });
          }

          let seq = existing.reduce((m, c) => Math.max(m, c.seq), 0);
          const note = maskOffensive(cleanText(body.comment ?? "")).slice(0, 140) || null;
          const cards = freshCards(quantity, new Set(existing.map((c) => c.key)));
          const rows = cards.map((c) => ({ raffleId: raffle.id, ownerId: user.id, orderId: order.id, seq: ++seq, cols: c.cols as any, key: c.key, comment: note }));
          await tx.bingoCard.createMany({ data: rows });

          if (bonus > 0) {
            await applyLedger(tx, { userId: user.id, amount: bonus, type: "TICKET_BONUS", refType: "order", refId: order.id, memo: `Bono +${bonus} por compra` });
            await payReferral(tx, user.id);
          }
          return { repeated: false as const, orderId: order.id, title: raffle.title, slug: raffle.slug, closesAt: raffle.closesAt, sold: existing.length + quantity, total: raffle.totalTickets, seqs: rows.map((r) => r.seq) };
        });

        if (result.repeated) return { ok: true, orderId: result.orderId, numbers: result.seqs };
        bustBingo(result.slug);
        bustRafflesCache();
        publishSold(result.slug, result.sold, result.total);
        if (user.email) void sendEmail({ to: user.email, ...purchaseEmail({ title: result.title, numbers: result.seqs, slug: result.slug, kind: "BINGO", closesAt: result.closesAt }) });
        return { ok: true, orderId: result.orderId, numbers: result.seqs };
      } catch (e: any) {
        if (e instanceof InsufficientFundsError) { set.status = 402; return { error: "insufficient_funds" }; }
        if (KNOWN.includes(e?.message)) { set.status = e.message === "raffle_not_found" ? 404 : 422; return { error: e.message }; }
        console.error("bingo buy failed", e);
        set.status = 500;
        return { error: "buy_failed" };
      }
    },
    { params: t.Object({ slug: t.String() }), body: t.Object({ quantity: t.Integer({ minimum: 1, maximum: 200 }), comment: t.Optional(t.String({ maxLength: 140 })), requestId: REQUEST_ID }) },
  )

  // --- Live state (public; includes `me` when signed in). Balls come out off a
  // synchronized timeline: future balls and the winner stay hidden until then. ---
  .get("/raffles/:slug/bingo", async ({ user, params, set, query }) => {
    const snap = await bingoSnapshot(params.slug);
    if (!snap || (snap.raffle.status === "DRAFT" && user?.role !== "ADMIN")) { set.status = 404; return { error: "not_found" }; }
    set.headers["cache-control"] = "no-store";
    const { raffle, game } = snap;
    const now = Date.now();
    const time = timelineOf(snap, now);
    const { participants: everyone, lettersDone } = progressAt(snap, time.revealed);
    // Same rule as the participant list: while a paid bingo is on sale, how many
    // cards each person holds is not told.
    const participants = time.status === "waiting" && raffle.ticketPrice > 0 ? everyone.map((p) => ({ ...p, cards: null })) : everyone;
    const drawnBalls = ballsOut(snap, time.revealed);
    const last = drawnBalls.length ? drawnBalls[drawnBalls.length - 1] : null;

    const vid = typeof query.vid === "string" ? query.vid : "";
    await trackViewer(raffle.id, user ? `user:${user.id}` : vid ? `anon:${vid}` : null);
    const viewers = await viewersOf(raffle.id, raffle.slug);
    const finished = time.status === "finished";

    let me: any = null;
    if (user) {
      const [myWins, lucky] = await Promise.all([
        finished
          ? db.bingoWin.findMany({ where: { raffleId: raffle.id, userId: user.id }, orderBy: { position: "asc" }, select: { shareUsd: true, claimCode: true, prizeStatus: true, card: { select: { comment: true } } } })
          : [],
        suertudoSet([user.id]),
      ]);
      me = {
        userId: user.id,
        nickname: user.nickname ?? user.username ?? "Tú",
        avatarUrl: user.avatarUrl ?? null,
        suertudo: lucky.has(user.id),
        cards: snap.cards.filter((c) => c.ownerId === user.id).map((c) => ({ id: c.id, seq: c.seq, ...colsToCard(c.cols) })),
        activeCardIndex: 0,
        // A tie can be won with several cards: add up the shares, list every code.
        win: myWins.length
          ? {
              shareUsd: myWins.reduce((s, w) => s + w.shareUsd, 0) / 100,
              claimCode: myWins[0].claimCode,
              claimCodes: myWins.map((w) => w.claimCode).filter((c): c is string => !!c),
              prizeStatus: myWins.every((w) => w.prizeStatus === "DELIVERED") ? "DELIVERED" : "PENDING",
              cards: myWins.length,
              message: myWins.map((w) => w.card?.comment).find((c) => c?.trim()) ?? null,
            }
          : null,
      };
    }

    return {
      slug: raffle.slug,
      status: time.status,
      serverNow: now,
      drawnBalls,
      currentBall: last != null ? ballOf(last) : null,
      nextBallInSec: Math.ceil(time.nextBallInMs / 1000),
      nextBallInMs: time.nextBallInMs,
      lastBallAt: time.lastBallAt,
      guess: game && time.status === "drawing" ? guessState(raffle.slug, game.startsAt, time.revealed + 1, user?.id ?? null) : null,
      prize: { title: raffle.title, description: raffle.description, valueUsd: raffle.prizeValue / 100, imageUrl: raffle.images?.[0] ?? "" },
      meta: {
        ticketPrice: raffle.ticketPrice,
        totalCards: raffle.totalTickets,
        soldCards: snap.cards.length,
        minCards: raffle.minTickets,
        maxPerUser: raffle.maxTicketsPerUser,
        paidOnly: raffle.paidOnly,
        playersCount: participants.length,
        closesAt: raffle.closesAt,
        raffleStatus: raffle.status,
        blocked: raffle.blocked, // paused: nobody waits in its hall
        startsAt: game?.startsAt ?? null,
        intervalSec: intervalOf(snap),
      },
      fairness: {
        commitment: raffle.commitment,
        ticketsRoot: raffle.ticketsRoot,
        drandRound: raffle.drandRound != null ? raffle.drandRound.toString() : null,
        // The seed would let anyone compute the winner early: only at the end.
        serverSeed: finished ? raffle.serverSeed : null,
        drandValue: finished ? raffle.drandValue : null,
        digest: finished ? raffle.drawDigest : null,
      },
      participants,
      lettersDone,
      totalCards: snap.cards.length,
      cardsPerNumber: snap.cardsPerNumber,
      viewers: Math.max(1, viewers.live), // whoever is asking counts
      viewersTotal: Math.max(1, viewers.total),
      me,
      winners: finished ? snap.winners : undefined,
    };
  }, { query: t.Object({ vid: t.Optional(t.String({ maxLength: 40, pattern: "^[A-Za-z0-9_-]*$" })) }) })

  // --- My cards in a raffle (full positions + win state) ---
  .get("/raffles/:slug/bingo/cards", async ({ user, params, set }) => {
    if (!requireUser(user, set)) return { error: "unauthenticated" };
    const snap = await bingoSnapshot(params.slug);
    if (!snap) { set.status = 404; return { error: "not_found" }; }
    const { raffle } = snap;
    // Read fresh: right after an edit the player must see exactly what was saved.
    const mine = await db.bingoCard.findMany({
      where: { raffleId: raffle.id, ownerId: user.id },
      orderBy: { seq: "asc" },
      include: { win: { select: { shareUsd: true, position: true, claimCode: true, prizeStatus: true } } },
    });
    const revealed = timelineOf(snap).status === "finished";
    return {
      editable: editWindowOpen(raffle.status, raffle.closesAt),
      editableUntil: editableUntilOf(raffle.closesAt),
      totalCards: snap.cards.length,
      cardsPerNumber: snap.cardsPerNumber,
      cards: mine.map((c) => ({ id: c.id, seq: c.seq, ...colsToCard(c.cols as unknown as BingoCols), win: revealed ? c.win ?? null : null })),
    };
  })

  // --- Edit a card within the classic rules (column ranges, no repeats, free
  // centre) and unique in the raffle. Owner only, while the window is open. ---
  .patch(
    "/bingo/cards/:id",
    async ({ user, params, body, set }) => {
      if (!requireUser(user, set)) return { error: "unauthenticated" };
      if (limited(`edit:${user.id}`, LIMITS.editPerUser)) { set.status = 429; return { error: "too_fast" }; }
      const cols: BingoCols = body.cols;
      if (!validateCols(cols)) { set.status = 422; return { error: "invalid_card" }; }
      return changeCard(params.id, user.id, set, () => ({ cols, key: colsKey(cols) }));
    },
    {
      params: t.Object({ id: t.String() }),
      body: t.Object({
        cols: t.Object({
          B: t.Array(t.Integer(), { maxItems: 5 }), I: t.Array(t.Integer(), { maxItems: 5 }), N: t.Array(t.Integer(), { maxItems: 4 }),
          G: t.Array(t.Integer(), { maxItems: 5 }), O: t.Array(t.Integer(), { maxItems: 5 }),
        }),
      }),
    },
  )

  // --- Swap a card for a new random one. Same rules. ---
  .post("/bingo/cards/:id/regenerate", async ({ user, params, set }) => {
    if (!requireUser(user, set)) return { error: "unauthenticated" };
    if (limited(`edit:${user.id}`, LIMITS.editPerUser)) { set.status = 429; return { error: "too_fast" }; }
    return changeCard(params.id, user.id, set, (taken) => freshCards(1, taken)[0]);
  });

/** Replace a card's numbers under the raffle lock, so an edit can never slip in
 * after the list was sealed for the draw. */
async function changeCard(cardId: string, userId: string, set: any, next: (taken: Set<string>) => { cols: BingoCols; key: string }) {
  const found = await db.bingoCard.findUnique({ where: { id: cardId }, select: { raffleId: true, ownerId: true } });
  if (!found || found.ownerId !== userId) { set.status = 404; return { error: "not_found" }; }
  const res = await db.$transaction(async (tx) => {
    const raffle = await lockRaffle(tx, { id: found.raffleId });
    if (!raffle || !editWindowOpen(raffle.status, raffle.closesAt)) return { error: "edit_closed" as const };
    const others = await tx.bingoCard.findMany({ where: { raffleId: raffle.id, id: { not: cardId } }, select: { key: true } });
    const taken = new Set(others.map((c) => c.key));
    const { cols, key } = next(new Set(taken));
    if (taken.has(key)) return { error: "duplicate_card" as const };
    const card = await tx.bingoCard.update({ where: { id: cardId }, data: { cols: cols as any, key }, select: { id: true, seq: true } });
    return { ok: true as const, slug: raffle.slug, card, cols };
  });
  if ("error" in res) { set.status = res.error === "duplicate_card" ? 409 : 422; return { error: res.error }; }
  bustBingo(res.slug);
  return { ok: true, id: res.card.id, seq: res.card.seq, ...colsToCard(res.cols) };
}

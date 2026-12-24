import { Elysia, t } from "elysia";
import type { GameType as DbGame, Prisma, Raffle } from "@prisma/client";
import { db } from "../../db";
import { createCommitment } from "../../fair";
import { SHOW_VERSION } from "../../show";
import { adminOnly } from "./guard";
import { logAdmin } from "../../lib/adminLog";
import { FAIR_VERSION, freezeRaffle, lockRaffle, refundRaffle, soldCount } from "../../lib/draw";
import { readImage, storageConfigured, uploadObject } from "../../lib/storage";
import { bustRafflesCache } from "../../lib/rafflesCache";
import { bustBingo } from "../../lib/bingoLive";
import { publishRafflesChanged } from "../../lib/liveRaffles";
import { forgetReminders, notifyCancelled, notifyOnce } from "../../lib/notify";

const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** The games the show can stage today (older ones only live in replays). */
const GAMES = ["ROCKETS", "BOMBS", "ROULETTE"] as const;
const ENTROPY = "drand: la primera ronda publicada después de cerrar la lista de participantes";

const games = t.Array(t.Union(GAMES.map((g) => t.Literal(g))), { maxItems: 3 });
const isoDate = t.String({ format: "date-time" });
const status = t.Union([t.Literal("DRAFT"), t.Literal("OPEN")]);

const common = {
  slug: t.String({ minLength: 1, maxLength: 80 }),
  title: t.String({ minLength: 1, maxLength: 140 }),
  description: t.String({ maxLength: 5000 }),
  images: t.Optional(t.Array(t.String({ maxLength: 500 }), { maxItems: 12 })),
  prizeValue: t.Integer({ minimum: 0, maximum: 100_000_000 }),
  ticketPrice: t.Integer({ minimum: 0, maximum: 100_000 }),
  totalTickets: t.Integer({ minimum: 1, maximum: 20_000 }),
  minTickets: t.Optional(t.Integer({ minimum: 0 })),
  maxTicketsPerUser: t.Optional(t.Nullable(t.Integer({ minimum: 1 }))),
  paidOnly: t.Optional(t.Boolean()),
  closesAt: t.Optional(t.Nullable(isoDate)),
  status: t.Optional(status),
};

const changed = (slug?: string) => { bustRafflesCache(); if (slug) bustBingo(slug); publishRafflesChanged(); };

/** Checks shared by both kinds of raffle. Returns an error code or null. */
async function problemWith(b: { slug: string; totalTickets: number; minTickets?: number; closesAt?: string | null; status?: string }): Promise<string | null> {
  if (!SLUG.test(b.slug)) return "invalid_slug";
  if ((b.minTickets ?? 1) > b.totalTickets) return "min_above_total";
  if (b.closesAt && b.status !== "DRAFT" && Date.parse(b.closesAt) < Date.now() + 60_000) return "date_in_past";
  if (await db.raffle.findUnique({ where: { slug: b.slug }, select: { id: true } })) return "slug_taken";
  return null;
}

// What a participant would want to know changed after they entered.
const TRACKED = ["prizeValue", "ticketPrice", "totalTickets", "minTickets", "maxTicketsPerUser", "winnersCount", "closesAt", "paidOnly", "bingoIntervalSec"] as const;

export const adminRaffles = new Elysia({ name: "admin-raffles", prefix: "/admin" })
  .use(adminOnly)
  .get("/raffles", async () => {
    const rows = await db.raffle.findMany({
      orderBy: { createdAt: "desc" },
      include: { _count: { select: { tickets: true, orders: true, bingoCards: true } }, bingoGame: { select: { startsAt: true, endsAt: true } }, show: { select: { startsAt: true, endsAt: true } } },
    });
    // The seed decides the draw: not even the panel shows it before the result.
    return rows.map(({ serverSeed, ...r }) => ({ ...r, serverSeed: r.status === "DRAWN" ? serverSeed : null, drandRound: r.drandRound?.toString() ?? null }));
  })

  // Create a ticket raffle.
  .post("/raffles", async ({ body, set, actor }) => {
    const chosen = body.games?.length ? body.games : [...GAMES];
    const finale = body.finale ?? (chosen.includes("ROULETTE") ? "ROULETTE" : chosen[chosen.length - 1]);
    const error = await problemWith(body) ?? (!chosen.includes(finale) ? "finale_not_in_games" : (body.winnersCount ?? 1) > body.totalTickets ? "too_many_winners" : null);
    if (error) { set.status = error === "slug_taken" ? 409 : 422; return { error }; }
    const { serverSeed, commitment } = await createCommitment();
    const r = await db.raffle.create({
      data: {
        ...baseData(body, "OPEN"), kind: "SHOW", commitment, serverSeed,
        winnersCount: body.winnersCount ?? 1, games: chosen as DbGame[], finale: finale as DbGame, showVersion: SHOW_VERSION,
      },
    });
    logAdmin(actor, "raffle.create", r.slug, { kind: "SHOW", status: r.status });
    changed();
    return { id: r.id, slug: r.slug, commitment, status: r.status };
  }, { body: t.Object({ ...common, winnersCount: t.Optional(t.Integer({ minimum: 1, maximum: 100 })), games: t.Optional(games), finale: t.Optional(t.Union(GAMES.map((g) => t.Literal(g)))) }) })

  // Create a bingo: ticketPrice is per CARD, totalTickets the cap of cards.
  // Born as a draft unless told otherwise.
  .post("/bingo", async ({ body, set, actor }) => {
    const error = await problemWith({ ...body, status: body.status ?? "DRAFT" });
    if (error) { set.status = error === "slug_taken" ? 409 : 422; return { error }; }
    const { serverSeed, commitment } = await createCommitment();
    const r = await db.raffle.create({
      data: { ...baseData(body, "DRAFT"), kind: "BINGO", commitment, serverSeed, winnersCount: 1, games: [], bingoIntervalSec: body.intervalSec ?? null },
    });
    logAdmin(actor, "raffle.create", r.slug, { kind: "BINGO", status: r.status });
    changed();
    return { id: r.id, slug: r.slug, commitment, status: r.status };
  }, { body: t.Object({ ...common, intervalSec: t.Optional(t.Integer({ minimum: 6, maximum: 60 })) }) })

  // Upload a raffle image to R2, returns its public URL.
  .post("/upload", async ({ body, set }) => {
    if (!storageConfigured()) { set.status = 503; return { error: "storage_not_configured" }; }
    const img = await readImage(body.file);
    if ("error" in img) { set.status = img.error === "too_large" ? 413 : 415; return img; }
    try {
      return { url: await uploadObject(`raffles/${crypto.randomUUID()}.${img.ext}`, img.bytes, img.type) };
    } catch (e) {
      console.error("raffle image upload", e);
      set.status = 502;
      return { error: "upload_failed" };
    }
  }, { body: t.Object({ file: t.File() }) })

  // Draw now: seals the participant list and lets the next drand round decide.
  // The scheduler finishes the job a few seconds later, like any other draw.
  .post("/raffles/:id/draw", async ({ params, set, actor }) => {
    const raffle = await db.raffle.findUnique({ where: { id: params.id } });
    if (!raffle) { set.status = 404; return { error: "not_found" }; }
    const res = await freezeRaffle(raffle.id, { manual: true });
    if (!res.ok) {
      set.status = res.reason === "below_minimum" ? 422 : 409;
      return res.reason === "below_minimum" ? { error: "below_min_tickets", ticketCount: res.count, minTickets: res.minTickets } : { error: res.reason };
    }
    logAdmin(actor, "raffle.draw", raffle.slug, { round: res.round });
    changed(raffle.slug);
    return { ok: true, status: "CLOSED", drawsAt: res.drawsAt, drandRound: res.round, winners: [] };
  })

  // Cancel a raffle, give the lingotes back and tell the participants.
  .post("/raffles/:id/cancel", async ({ params, set, actor }) => {
    const raffle = await db.raffle.findUnique({ where: { id: params.id } });
    if (!raffle) { set.status = 404; return { error: "not_found" }; }
    const sold = await soldCount(db, raffle);
    const res = await refundRaffle(raffle.id);
    if (!res) { set.status = 409; return { error: "not_cancellable", status: raffle.status }; }
    logAdmin(actor, "raffle.cancel", raffle.slug, res);
    changed(raffle.slug);
    if (raffle.status !== "DRAFT") void notifyOnce(raffle.id, "cancelled", () => notifyCancelled(raffle, sold));
    return { ok: true, refundedOrders: res.orders, refundedLingotes: res.lingotes };
  })

  // Block / unblock. A blocked raffle stays visible as "no disponible", can't
  // sell and is skipped by the scheduler. Every toggle goes to blockHistory.
  .post("/raffles/:id/block", async ({ params, body, set, actor }) => {
    const raffle = await db.raffle.findUnique({ where: { id: params.id } });
    if (!raffle) { set.status = 404; return { error: "not_found" }; }
    const reason = body.reason?.trim() || null;
    if (body.blocked && !reason) { set.status = 422; return { error: "reason_required" }; }
    const history = Array.isArray(raffle.blockHistory) ? raffle.blockHistory : [];
    const entry = { at: new Date().toISOString(), action: body.blocked ? "block" : "unblock", reason };
    await db.raffle.update({ where: { id: raffle.id }, data: { blocked: body.blocked, blockReason: body.blocked ? reason : null, blockHistory: [...history, entry] as Prisma.InputJsonValue } });
    logAdmin(actor, body.blocked ? "raffle.block" : "raffle.unblock", raffle.slug, { reason });
    changed(raffle.slug);
    return { ok: true, blocked: body.blocked, blockReason: body.blocked ? reason : null };
  }, { body: t.Object({ blocked: t.Boolean(), reason: t.Optional(t.String({ maxLength: 300 })) }) })

  // Edit a raffle; only the fields sent change. Text and photos can always be
  // fixed. Rules lock once the list is sealed, and changes made while people are
  // already in are logged publicly on the raffle page. All under the raffle's
  // lock, so a sale or the closing can't slip in between checking and saving.
  .patch("/raffles/:id", async ({ params, body, set, actor }) => {
    const res = await db.$transaction(async (tx) => {
      const raffle = await lockRaffle(tx, { id: params.id });
      if (!raffle) return { code: 404, error: "not_found" };
      const { title, description, images, intervalSec, closesAt, ...rules } = body;
      const cosmetic: Prisma.RaffleUpdateInput = { title, description, images };
      const wantsRules = Object.values({ ...rules, intervalSec, closesAt }).some((v) => v !== undefined);
      const editable = (raffle.status === "OPEN" || raffle.status === "DRAFT") && !raffle.legacy;
      if (wantsRules && !editable && !sameRules(raffle, body)) return { code: 409, error: "locked", status: raffle.status };

      const data: any = editable ? { ...cosmetic, ...rules } : cosmetic;
      if (editable) {
        if (intervalSec !== undefined) data.bingoIntervalSec = intervalSec;
        if (closesAt !== undefined) data.closesAt = closesAt ? new Date(closesAt) : null;
        const sold = await soldCount(tx, raffle);
        const next = { ...raffle, ...data } as Raffle;
        const goingLive = next.status === "OPEN";
        const error =
          next.totalTickets < sold ? "total_below_sold"
            : next.minTickets > next.totalTickets ? "min_above_total"
              : raffle.status === "OPEN" && next.status === "DRAFT" && sold > 0 ? "already_selling"
                : sold > 0 && next.ticketPrice !== raffle.ticketPrice ? "price_locked"
                  : raffle.kind === "SHOW" && next.finale && !next.games.includes(next.finale) ? "finale_not_in_games"
                    // An open raffle may be saved with the date it already had.
                    : goingLive && next.closesAt && next.closesAt.getTime() < Date.now() + 60_000 && !(raffle.status === "OPEN" && next.closesAt.getTime() === raffle.closesAt?.getTime()) ? "date_in_past"
                      : goingLive && !next.closesAt ? "date_required"
                        : null;
        if (error) return { code: 422, error, sold };
        if (raffle.status === "DRAFT" && goingLive) data.opensAt = new Date();
        if (sold > 0) {
          const at = new Date().toISOString();
          const diff = TRACKED.filter((k) => data[k] !== undefined && String(data[k] instanceof Date ? data[k].toISOString() : data[k]) !== String(raffle[k] instanceof Date ? (raffle[k] as Date).toISOString() : raffle[k]))
            .map((k) => ({ at, field: k, from: raffle[k], to: data[k] }));
          if (diff.length) data.changeLog = [...(Array.isArray(raffle.changeLog) ? raffle.changeLog : []), ...diff];
        }
      }
      return { before: raffle, updated: await tx.raffle.update({ where: { id: raffle.id }, data }) };
    }, { timeout: 20_000 });
    if ("code" in res) { const { code, ...problem } = res; set.status = code; return problem; }
    const { before, updated } = res;
    if (updated.closesAt?.getTime() !== before.closesAt?.getTime()) await forgetReminders(updated.id);
    logAdmin(actor, before.status === "DRAFT" && updated.status === "OPEN" ? "raffle.publish" : "raffle.edit", before.slug, body);
    changed(before.slug);
    return { ok: true, id: updated.id, status: updated.status, closesAt: updated.closesAt };
  }, {
    body: t.Object({
      title: t.Optional(common.title), description: t.Optional(common.description), images: common.images,
      prizeValue: t.Optional(common.prizeValue), ticketPrice: t.Optional(common.ticketPrice), totalTickets: t.Optional(common.totalTickets),
      minTickets: common.minTickets, maxTicketsPerUser: common.maxTicketsPerUser, paidOnly: common.paidOnly, closesAt: common.closesAt, status: common.status,
      winnersCount: t.Optional(t.Integer({ minimum: 1, maximum: 100 })),
      games: t.Optional(games), finale: t.Optional(t.Union(GAMES.map((g) => t.Literal(g)))),
      intervalSec: t.Optional(t.Integer({ minimum: 6, maximum: 60 })),
    }),
  })

  // Hard-delete a raffle and everything tied to it. Irreversible, meant for
  // drafts and tests: once money moved, cancel it instead.
  .delete("/raffles/:id", async ({ params, set, actor }) => {
    const res = await db.$transaction(async (tx) => {
      const raffle = await lockRaffle(tx, { id: params.id });
      if (!raffle) return { code: 404, error: "not_found" };
      const where = { raffleId: raffle.id };
      const spent = await tx.order.aggregate({ where: { ...where, status: "CONFIRMED" }, _sum: { costLingotes: true } });
      if ((spent._sum.costLingotes ?? 0) > 0) return { code: 409, error: "has_paid_orders" };
      const bingoWins = await tx.bingoWin.deleteMany({ where });
      const bingoCards = await tx.bingoCard.deleteMany({ where });
      await tx.bingoGame.deleteMany({ where });
      const winners = await tx.winner.deleteMany({ where });
      const tickets = await tx.ticket.deleteMany({ where });
      const orders = await tx.order.deleteMany({ where });
      await tx.notificationLog.deleteMany({ where });
      await tx.raffle.delete({ where: { id: raffle.id } });
      return { slug: raffle.slug, winners: winners.count, tickets: tickets.count, orders: orders.count, bingoWins: bingoWins.count, bingoCards: bingoCards.count };
    }, { timeout: 60_000 });
    if ("code" in res) { set.status = res.code; return { error: res.error }; }
    logAdmin(actor, "raffle.delete", res.slug, res);
    changed(res.slug);
    return { ok: true, deleted: res };
  })

  // Economics + full participant table of a raffle, tickets or bingo.
  .get("/raffles/:id/detail", async ({ params, set }) => {
    const raffle = await db.raffle.findUnique({ where: { id: params.id } });
    if (!raffle) { set.status = 404; return { error: "not_found" }; }
    const [orders, sold] = await Promise.all([
      db.order.findMany({
        where: { raffleId: raffle.id, ...(raffle.status === "CANCELLED" ? {} : { status: "CONFIRMED" }) },
        include: {
          user: { select: { id: true, nickname: true, email: true, country: true, createdAt: true, balance: true, signupIp: true, lastIp: true } },
          tickets: { select: { number: true, comment: true } }, bingoCards: { select: { seq: true, comment: true } },
        },
        orderBy: { createdAt: "asc" },
      }),
      soldCount(db, raffle),
    ]);
    const byUser = new Map<string, any>();
    for (const o of orders) {
      let row = byUser.get(o.userId);
      if (!row) byUser.set(o.userId, (row = {
        userId: o.userId, nickname: o.user.nickname, email: o.user.email, country: o.user.country, accountCreatedAt: o.user.createdAt, balance: o.user.balance,
        ip: o.user.lastIp ?? o.user.signupIp, tickets: 0, lingotesSpent: 0, firstBoughtAt: o.createdAt, lastBoughtAt: o.createdAt, numbers: [], comments: [],
      }));
      row.tickets += o.quantity;
      row.lingotesSpent += o.costLingotes;
      row.lastBoughtAt = o.createdAt;
      for (const e of [...o.tickets.map((x) => ({ n: x.number, c: x.comment })), ...o.bingoCards.map((x) => ({ n: x.seq, c: x.comment }))]) {
        row.numbers.push(e.n);
        if (e.c?.trim() && !row.comments.includes(e.c.trim())) row.comments.push(e.c.trim());
      }
    }
    const participants = [...byUser.values()].sort((a, b) => b.tickets - a.tickets);
    // Several accounts behind one address: usually one person, worth a look.
    const perIp = new Map<string, number>();
    for (const p of participants) if (p.ip) perIp.set(p.ip, (perIp.get(p.ip) ?? 0) + 1);
    for (const p of participants) { p.sameIp = p.ip ? perIp.get(p.ip)! - 1 : 0; delete p.ip; }

    const revenueLingotes = orders.filter((o) => o.status === "CONFIRMED").reduce((s, o) => s + o.costLingotes - o.bonusLingotes, 0);
    const revenueUsdCents = revenueLingotes * 10; // 10 lingotes = 1 USD
    const prizeCostUsdCents = raffle.legacy || raffle.status === "CANCELLED" ? 0 : raffle.prizeValue;
    return {
      raffle: {
        id: raffle.id, slug: raffle.slug, title: raffle.title, status: raffle.status, kind: raffle.kind, legacy: raffle.legacy,
        totalTickets: raffle.totalTickets, minTickets: raffle.minTickets, ticketPrice: raffle.ticketPrice, prizeValue: raffle.prizeValue,
        opensAt: raffle.opensAt, closesAt: raffle.closesAt, drawnAt: raffle.drawnAt, extensionCount: raffle.extensionCount, extensions: raffle.extensions ?? [], changeLog: raffle.changeLog ?? [],
      },
      metrics: {
        soldTickets: sold, fillPct: Math.round((sold / raffle.totalTickets) * 100), uniqueBuyers: participants.length, orders: orders.length,
        revenueLingotes, revenueUsdCents, prizeCostUsdCents, profitUsdCents: revenueUsdCents - prizeCostUsdCents, reachedMin: sold >= raffle.minTickets,
      },
      participants,
    };
  });

function baseData(b: any, fallback: "OPEN" | "DRAFT") {
  return {
    slug: b.slug, title: b.title.trim(), description: b.description.trim(), images: b.images ?? [],
    prizeValue: b.prizeValue, ticketPrice: b.ticketPrice, totalTickets: b.totalTickets, minTickets: b.minTickets ?? 1,
    maxTicketsPerUser: b.maxTicketsPerUser ?? null, paidOnly: b.paidOnly ?? false, status: (b.status ?? fallback) as "OPEN" | "DRAFT",
    opensAt: new Date(), closesAt: b.closesAt ? new Date(b.closesAt) : null, entropySource: ENTROPY, fairVersion: FAIR_VERSION,
  };
}

/** The panel sends the whole form back; saving only a new photo on a finished
 * raffle must not be refused because the (unchanged) rules came along. */
function sameRules(r: Raffle, b: any): boolean {
  const pairs: [unknown, unknown][] = [
    [b.prizeValue, r.prizeValue], [b.ticketPrice, r.ticketPrice], [b.totalTickets, r.totalTickets], [b.minTickets, r.minTickets],
    [b.winnersCount, r.winnersCount], [b.paidOnly, r.paidOnly], [b.maxTicketsPerUser, r.maxTicketsPerUser],
    [b.closesAt === undefined ? undefined : b.closesAt ? Math.floor(Date.parse(b.closesAt) / 60_000) : null, r.closesAt ? Math.floor(r.closesAt.getTime() / 60_000) : null],
  ];
  return pairs.every(([sent, now]) => sent === undefined || (sent ?? null) === (now ?? null)) && b.status === undefined;
}

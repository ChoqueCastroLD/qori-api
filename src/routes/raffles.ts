// Public raffle browsing: lists, detail, participants, the show and the data
// anyone needs to re-verify a draw.
import { Elysia, t } from "elysia";
import { db } from "../db";
import { sessionFromToken, SESSION_COOKIE } from "../lib/auth";
import { raffleCache } from "../lib/rafflesCache";
import { suertudoSet } from "../lib/suertudo";
import { looksOf, type Look } from "../lib/looks";
import { isRevealing, liteRaffle, publicRaffle, PUBLIC_USER, RAFFLE_INCLUDE, type PublicRaffle } from "../lib/raffleView";
import { ballOrder, type BingoCols } from "../lib/bingo";
import { withUser } from "./auth";

const WEB_ORIGIN = process.env.WEB_ORIGIN || "http://localhost:4321";
const LISTED = ["OPEN", "CLOSED", "DRAWING", "DRAWN", "CANCELLED"] as const;
const ACTIVE = new Set(["OPEN", "CLOSED", "DRAWING"]);

/** Every public raffle, newest activity first. */
const listAll = raffleCache(5000, async (): Promise<PublicRaffle[]> => {
  const rows = await db.raffle.findMany({
    // Blocked raffles stay visible (marked "no disponible"); they just can't
    // sell and are skipped by the scheduler.
    where: { status: { in: [...LISTED] } },
    orderBy: [{ status: "asc" }, { closesAt: "asc" }, { createdAt: "desc" }],
    include: RAFFLE_INCLUDE,
  });
  const list = rows.map((r) => publicRaffle(r)), looks = await looksOf(list.flatMap((r) => r.winners.map((w) => w.userId)));
  return list.map((r) => ({ ...r, winners: r.winners.map((w) => ({ ...w, look: looks.get(w.userId ?? "") })) }));
});
const listRaffles = () => listAll("");

const detail = raffleCache(1000, async (slug) => {
  const row = await db.raffle.findUnique({ where: { slug }, include: RAFFLE_INCLUDE });
  if (!row) return null;
  const r = publicRaffle(row);
  const ids = r.winners.map((w) => w.userId), [lucky, looks] = await Promise.all([suertudoSet(ids), looksOf(ids)]);
  return {
    ...r,
    show: r.kind === "SHOW" ? r.live : null, // kept for older clients
    winners: r.winners.map((w) => ({ ...w, suertudo: !!w.userId && lucky.has(w.userId), look: looks.get(w.userId ?? "") })),
  };
});

const participantsOf = raffleCache(3000, async (slug) => {
  const raffle = await db.raffle.findUnique({ where: { slug }, select: { id: true, status: true, ticketPrice: true, kind: true } });
  if (!raffle || raffle.status === "DRAFT") return null;
  const grouped = raffle.kind === "BINGO"
    ? await db.bingoCard.groupBy({ by: ["ownerId"], where: { raffleId: raffle.id }, _count: { _all: true } })
    : await db.ticket.groupBy({ by: ["ownerId"], where: { raffleId: raffle.id, ownerId: { not: null } }, _count: { _all: true } });
  const ids = grouped.map((g) => g.ownerId!);
  const [users, lucky, looks] = await Promise.all([
    db.user.findMany({ where: { id: { in: ids } }, select: PUBLIC_USER }),
    suertudoSet(ids), looksOf(ids),
  ]);
  const byId = new Map(users.map((u) => [u.id, u]));
  const hideCounts = raffle.ticketPrice > 0 && raffle.status !== "DRAWN" && raffle.status !== "DRAWING";
  const rows = grouped.map((g) => {
    const u = byId.get(g.ownerId!);
    return { username: u?.username ?? null, nickname: u?.nickname ?? null, avatarUrl: u?.avatarUrl ?? null, tickets: g._count._all, suertudo: lucky.has(g.ownerId!), look: looks.get(g.ownerId!) };
  });
  const totalTickets = rows.reduce((s, r) => s + r.tickets, 0);
  const participants = hideCounts
    ? rows.sort((a, b) => (a.nickname ?? a.username ?? "").localeCompare(b.nickname ?? b.username ?? "")).map((r) => ({ ...r, tickets: null }))
    : rows.sort((a, b) => b.tickets - a.tickets);
  return { count: rows.length, totalTickets, hideCounts, participants };
});

const showOf = raffleCache(1000, async (slug) => {
  const raffle = await db.raffle.findUnique({ where: { slug }, include: { ...RAFFLE_INCLUDE, show: true } });
  if (!raffle?.show) return null;
  const tickets = await db.ticket.findMany({
    where: { raffleId: raffle.id },
    orderBy: { number: "asc" },
    select: { number: true, comment: true, createdAt: true, ownerId: true, owner: { select: { nickname: true, avatarUrl: true, username: true } } },
  });
  const pub = publicRaffle(raffle), ids = tickets.map((tk) => tk.ownerId), [lucky, looks] = await Promise.all([suertudoSet(ids), looksOf(ids)]);
  return {
    raffle: { slug: raffle.slug, title: raffle.title, winnersCount: raffle.winnersCount, ticketPrice: raffle.ticketPrice, prizeValue: raffle.prizeValue, image: raffle.images[0] ?? null },
    show: raffle.show.stages,
    participants: tickets.map((tk) => ({
      number: tk.number, comment: tk.comment, ownerId: tk.ownerId, suertudo: !!tk.ownerId && lucky.has(tk.ownerId), look: looks.get(tk.ownerId ?? ""),
      nickname: tk.owner?.nickname ?? null, avatarUrl: tk.owner?.avatarUrl ?? null, username: tk.owner?.username ?? null,
      boughtAt: tk.createdAt,
    })),
    startsAt: raffle.show.startsAt,
    endsAt: pub.live?.endsAt ?? null,
    fairness: pub.fairness,
  };
});

// Nearest raffle to enter, for banners on any origin. Raw values (amounts + UTC
// dates); the consumer formats. 200 with raffle:null when nothing is open.
async function publicFeatured(set: any) {
  set.headers["cache-control"] = "public, max-age=60, s-maxage=60";
  set.headers["access-control-allow-origin"] = "*";
  const now = new Date();
  const r = await db.raffle.findFirst({
    where: { status: "OPEN", blocked: false, legacy: false, closesAt: { gt: now } },
    orderBy: { closesAt: "asc" },
    include: { _count: { select: { tickets: true, bingoCards: true } } },
  });
  if (!r) return { serverNow: now.toISOString(), raffle: null };
  return {
    serverNow: now.toISOString(),
    raffle: {
      id: r.id,
      slug: r.slug,
      kind: r.kind,
      url: `${WEB_ORIGIN}/sorteos/${r.slug}`,
      status: "open",
      prize: { name: r.title, imageUrl: r.images?.[0] ?? null, valueAmount: r.prizeValue / 100, currency: "USD" },
      endsAt: r.closesAt!.toISOString(),
      drawTimezone: "America/Lima",
      ticketPriceAmount: r.ticketPrice / 10, // lingotes -> USD (10 lingotes = 1 USD)
      minTickets: r.minTickets,
      maxTickets: r.totalTickets,
      soldTickets: r.kind === "BINGO" ? r._count.bingoCards : r._count.tickets,
      cashAlternative: true,
      sameDayDelivery: true,
      provablyFair: true,
      minAge: 18,
    },
  };
}

/** What anyone can read. It doesn't look at who is asking, so it goes before the
 * session in app.ts and a crowd costs no session lookups. */
export const publicRaffles = new Elysia({ name: "public-raffles" })
  .get("/public/v1/raffles/featured", ({ set }) => publicFeatured(set))
  .get("/public/raffles/featured", ({ set }) => publicFeatured(set))

  .get("/raffles", async ({ set }) => {
    set.headers["cache-control"] = "public, max-age=5";
    return listRaffles();
  })

  // Only what's happening now, in a tiny payload. serverNow lets clients correct
  // a wrong device clock, so every countdown agrees with ours.
  .get("/raffles/active", async ({ set }) => {
    set.headers["cache-control"] = "no-store";
    const all = await listRaffles();
    return { serverNow: Date.now(), raffles: all.filter((r) => ACTIVE.has(r.status)).map(liteRaffle) };
  })

  .get("/raffles/:slug", async ({ params, set, cookie }) => {
    const r = await detail(params.slug);
    // Admins can preview a draft on its real page before publishing it.
    if (!r || (r.status === "DRAFT" && (await sessionFromToken(cookie[SESSION_COOKIE]?.value))?.user.role !== "ADMIN")) {
      set.status = 404;
      return { error: "not_found" };
    }
    return { ...r, serverNow: Date.now() };
  })

  // Who's in, for transparency. Paid raffles hide HOW MANY each person holds
  // until the draw, so nobody can read other people's odds.
  .get("/raffles/:slug/participants", async ({ params, set }) => {
    const list = await participantsOf(params.slug);
    if (!list) { set.status = 404; return { error: "not_found" }; }
    set.headers["cache-control"] = "public, max-age=3";
    return list;
  })

  // The generated show plus the canonical participant list (animation, replay
  // and verification). ownerId is an opaque id: with it anyone can rebuild the
  // published root of the list.
  .get("/raffles/:slug/show", async ({ params, set }) => {
    const show = await showOf(params.slug);
    if (!show) { set.status = 404; return { error: "no_show" }; }
    return { ...show, serverNow: Date.now() };
  })

  // Everything needed to replay and re-verify a finished bingo: all the cards,
  // the full ball order and the revealed seed.
  .get("/raffles/:slug/bingo/audit", async ({ params, set }) => {
    const raffle = await db.raffle.findUnique({ where: { slug: params.slug }, include: RAFFLE_INCLUDE });
    if (!raffle || raffle.kind !== "BINGO" || raffle.status !== "DRAWN" || !raffle.drawDigest) { set.status = 404; return { error: "not_found" }; }
    if (isRevealing(raffle)) { set.status = 409; return { error: "still_playing" }; }
    const cards = await db.bingoCard.findMany({
      where: { raffleId: raffle.id },
      orderBy: { seq: "asc" },
      select: { id: true, seq: true, cols: true, key: true, ownerId: true, owner: { select: PUBLIC_USER }, win: { select: { shareUsd: true } } },
    });
    const pub = publicRaffle(raffle);
    const ids = cards.map((c) => c.ownerId), [lucky, looks] = await Promise.all([suertudoSet(ids), looksOf(ids)]);
    const players = new Map<string, { userId: string; nickname: string; avatarUrl: string | null; username: string | null; suertudo: boolean; look?: Look }>();
    for (const c of cards) {
      if (!players.has(c.ownerId)) players.set(c.ownerId, {
        userId: c.ownerId, nickname: c.owner.nickname ?? c.owner.username ?? "Jugador",
        avatarUrl: c.owner.avatarUrl, username: c.owner.username, suertudo: lucky.has(c.ownerId), look: looks.get(c.ownerId),
      });
    }
    set.headers["cache-control"] = "public, max-age=300";
    return {
      raffle: { slug: raffle.slug, title: raffle.title, prizeUsd: raffle.prizeValue / 100, intervalSec: raffle.bingoGame?.intervalSec ?? 18, startsAt: raffle.bingoGame?.startsAt ?? null },
      fairness: pub.fairness,
      balls: ballOrder(raffle.drawDigest),
      players: [...players.values()],
      cards: cards.map((c) => ({ seq: c.seq, key: c.key, ownerId: c.ownerId, cols: c.cols as unknown as BingoCols, won: !!c.win })),
      winners: pub.winners.map((w) => ({ ...w, look: looks.get(w.userId ?? "") })),
    };
  }, { params: t.Object({ slug: t.String() }) });

export const raffles = new Elysia({ name: "raffles" })
  .use(withUser)
  // What the caller holds here: enough to draw the buy panel in one request.
  .get("/raffles/:slug/mine", async ({ params, user, set }) => {
    if (!user) { set.status = 401; return { error: "unauthenticated" }; }
    const raffle = await db.raffle.findUnique({ where: { slug: params.slug }, select: { id: true, kind: true } });
    if (!raffle) { set.status = 404; return { error: "not_found" }; }
    const where = { raffleId: raffle.id, ownerId: user.id };
    const [numbers, paid] = await Promise.all([
      raffle.kind === "BINGO"
        ? db.bingoCard.findMany({ where, select: { seq: true }, orderBy: { seq: "asc" } }).then((r) => r.map((x) => x.seq))
        : db.ticket.findMany({ where, select: { number: true }, orderBy: { number: "asc" } }).then((r) => r.map((x) => x.number)),
      db.topUp.count({ where: { userId: user.id, status: "PAID" } }),
    ]);
    return { numbers, hasPaid: paid > 0, balance: user.balance, canBuy: user.canBuy };
  });

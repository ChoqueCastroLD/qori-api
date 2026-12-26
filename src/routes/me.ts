import { Elysia, t } from "elysia";
import type { Prisma, User } from "@prisma/client";
import { db } from "../db";
import { publicUser, withUser } from "./auth";
import { publicBase, readImage, storageConfigured, uploadObject } from "../lib/storage";
import { logActivity } from "../lib/activity";
import { limited, LIMITS } from "../lib/rateLimit";
import { cleanText, isOffensive } from "../lib/chatFilter";
import { isRevealing } from "../lib/raffleView";
import { looksOf } from "../lib/looks";

// Handles that collide with routes/brand and can't be taken as usernames.
const RESERVED_USERNAMES = new Set([
  "admin", "api", "u", "sorteos", "sorteo", "ganadores", "recargar", "cuenta", "bingo", "referidos",
  "entrar", "registro", "verificar", "como-funciona", "legal", "support", "recuperar", "ayuda", "help",
  "soporte", "qori", "qoricc", "null", "undefined", "live", "me", "www", "app", "oficial", "moderador",
]);
const USERNAME_COOLDOWN_DAYS = 15;

function requireUser(user: User | null, set: any): user is User {
  if (!user) { set.status = 401; return false; }
  return true;
}

/** Only our own storage or the Google photo: an arbitrary URL here would make
 * every visitor's browser call a server of the user's choosing. */
function allowedAvatar(url: string): boolean {
  if (url === "") return true;
  // Every viewer's browser will ask for this address: exactly as written, with
  // no ".." that could make it end somewhere else.
  if (!URL.canParse(url) || new URL(url).href !== url || !/^https:\/\/[\w.-]+(?:\/[\w=-][\w.=-]*)+$/.test(url)) return false;
  const base = publicBase();
  return (!!base && url.startsWith(`${base}/avatars/`)) || /^https:\/\/lh\d\.googleusercontent\.com\//.test(url);
}

const RAFFLE_CARD = {
  slug: true, title: true, status: true, images: true, kind: true, closesAt: true, drawnAt: true, legacy: true, prizeValue: true,
  bingoGame: { select: { endsAt: true } }, show: { select: { startsAt: true, endsAt: true } },
} as const;

/** Hide a result the user hasn't been told yet (their own win included). */
function raffleCard(r: any) {
  const live = isRevealing(r);
  return { slug: r.slug, title: r.title, status: live ? "DRAWING" : r.status, images: r.images, kind: r.kind, closesAt: r.closesAt };
}

/** How many entries someone holds in a paid raffle isn't told until the draw. */
const SECRET = { ticketPrice: { gt: 0 }, status: { in: ["OPEN", "CLOSED"] } } satisfies Prisma.RaffleWhereInput;

export const me = new Elysia({ name: "me" })
  .use(withUser)
  // --- Profile ---
  .patch("/me/profile", async ({ user, body, set }) => {
    if (!requireUser(user, set)) return { error: "unauthenticated" };
    const data: any = {};
    if (body.nickname !== undefined) {
      const nickname = cleanText(body.nickname);
      if (isOffensive(nickname)) { set.status = 422; return { error: "nickname_offensive" }; }
      data.nickname = nickname || null;
    }
    if (body.phone !== undefined) data.phone = cleanText(body.phone) || null;
    if (body.country !== undefined) data.country = body.country.toUpperCase();
    if (body.emailAlerts !== undefined) data.emailAlerts = body.emailAlerts;

    // Username handle: validated, unique, changeable once every 15 days.
    const uname = body.username?.trim().toLowerCase();
    if (uname !== undefined && uname !== (user.username ?? "")) {
      if (!/^[a-z0-9_]{3,20}$/.test(uname)) { set.status = 422; return { error: "username_invalid" }; }
      if (RESERVED_USERNAMES.has(uname) || isOffensive(uname.replace(/_/g, " "))) { set.status = 422; return { error: "username_reserved" }; }
      if (user.usernameChangedAt) {
        const days = (Date.now() - user.usernameChangedAt.getTime()) / 86_400_000;
        if (days < USERNAME_COOLDOWN_DAYS) { set.status = 429; return { error: "username_cooldown", daysLeft: Math.ceil(USERNAME_COOLDOWN_DAYS - days) }; }
      }
      if (await db.user.findUnique({ where: { username: uname }, select: { id: true } })) { set.status = 409; return { error: "username_taken" }; }
      data.username = uname;
      data.usernameChangedAt = new Date();
    }

    if (body.avatarUrl !== undefined && body.avatarUrl !== (user.avatarUrl ?? "")) {
      if (!allowedAvatar(body.avatarUrl)) { set.status = 422; return { error: "avatar_invalid" }; }
      data.avatarUrl = body.avatarUrl || null;
    }

    let updated: User;
    try {
      updated = await db.user.update({ where: { id: user.id }, data });
    } catch (e: any) {
      if (e?.code === "P2002") { set.status = 409; return { error: "username_taken" }; } // lost the race
      throw e;
    }
    if (data.username) await logActivity(user.id, "username_change", { from: user.username ?? null, to: data.username });
    if (data.avatarUrl) await logActivity(user.id, "avatar_change", { to: data.avatarUrl });
    return { user: publicUser(updated) };
  }, {
    body: t.Object({
      nickname: t.Optional(t.String({ maxLength: 40 })),
      username: t.Optional(t.String({ maxLength: 20 })),
      avatarUrl: t.Optional(t.String({ maxLength: 500 })),
      phone: t.Optional(t.String({ maxLength: 30 })),
      country: t.Optional(t.String({ pattern: "^[A-Za-z]{2}$" })),
      emailAlerts: t.Optional(t.Boolean()),
    }),
  })

  // --- Avatar upload (R2) ---
  .post("/me/avatar", async ({ user, body, set }) => {
    if (!requireUser(user, set)) return { error: "unauthenticated" };
    if (!storageConfigured()) { set.status = 503; return { error: "storage_not_configured" }; }
    if (limited(`upload:${user.id}`, LIMITS.uploadPerUser)) { set.status = 429; return { error: "too_many_requests" }; }
    const img = await readImage(body.file);
    if ("error" in img) { set.status = img.error === "too_large" ? 413 : 415; return img; }
    try {
      const url = await uploadObject(`avatars/${user.id}/${crypto.randomUUID()}.${img.ext}`, img.bytes, img.type);
      const updated = await db.user.update({ where: { id: user.id }, data: { avatarUrl: url } });
      await logActivity(user.id, "avatar_change", { to: url });
      return { url, user: publicUser(updated) };
    } catch (e) {
      console.error("avatar upload", e);
      set.status = 502;
      return { error: "upload_failed" };
    }
  }, { body: t.Object({ file: t.File() }) })

  // --- Public profile (view-only, no money, email or edit options) ---
  .get("/u/:username", async ({ params, set }) => {
    const u = await db.user.findUnique({ where: { username: params.username.toLowerCase() } });
    if (!u) { set.status = 404; return { error: "not_found" }; }
    const [tickets, cards, wins, bingoWins, orders, activities, paid, looks] = await Promise.all([
      db.ticket.count({ where: { ownerId: u.id, NOT: { raffle: SECRET } } }),
      db.bingoCard.count({ where: { ownerId: u.id, NOT: { raffle: SECRET } } }),
      db.winner.findMany({ where: { userId: u.id }, include: { raffle: { select: RAFFLE_CARD } } }),
      db.bingoWin.findMany({ where: { userId: u.id }, include: { raffle: { select: RAFFLE_CARD } } }),
      db.order.findMany({ where: { userId: u.id, status: "CONFIRMED" }, include: { raffle: { select: { slug: true, title: true, images: true, kind: true, status: true, ticketPrice: true } } }, orderBy: { createdAt: "desc" }, take: 60 }),
      db.activity.findMany({ where: { userId: u.id }, orderBy: { createdAt: "desc" }, take: 40 }),
      db.topUp.count({ where: { userId: u.id, status: "PAID" } }),
      looksOf([u.id]),
    ]);
    const told = [...wins, ...bingoWins].filter((w) => !isRevealing(w.raffle));
    const secret = (r: { status: string; ticketPrice: number }) => r.ticketPrice > 0 && (r.status === "OPEN" || r.status === "CLOSED");
    const wonSlugs = new Map(told.map((w) => [w.raffle.slug, w]));
    const feed = [
      ...[...wonSlugs.values()].map((w) => ({ type: "win" as string, at: w.createdAt, raffle: { slug: w.raffle.slug, title: w.raffle.title, image: w.raffle.images[0] ?? null, kind: w.raffle.kind } })),
      ...orders.map((o) => ({ type: "purchase" as string, at: o.createdAt, quantity: secret(o.raffle) ? null : o.quantity, raffle: { slug: o.raffle.slug, title: o.raffle.title, image: o.raffle.images[0] ?? null, kind: o.raffle.kind } })),
      ...activities.map((a) => ({ type: a.type, at: a.createdAt, data: a.data })),
    ].sort((a, b) => b.at.getTime() - a.at.getTime()).slice(0, 80);
    return {
      profile: {
        username: u.username, nickname: u.nickname, avatarUrl: u.avatarUrl, country: u.country, createdAt: u.createdAt,
        ticketsTotal: tickets + cards, winsCount: told.length, suertudo: paid > 0, look: looks.get(u.id),
      },
      feed,
    };
  })

  // --- Wallet: ledger history + balance ---
  .get("/me/wallet", async ({ user, set }) => {
    if (!requireUser(user, set)) return { error: "unauthenticated" };
    const entries = await db.ledgerEntry.findMany({ where: { userId: user.id, amount: { not: 0 } }, orderBy: { createdAt: "desc" }, take: 100 });
    return { balance: user.balance, entries };
  })

  // --- Referrals ---
  .get("/me/referrals", async ({ user, set }) => {
    if (!requireUser(user, set)) return { error: "unauthenticated" };
    const [referred, earned, visits] = await Promise.all([
      db.user.findMany({ where: { referredById: user.id }, select: { nickname: true, createdAt: true, referralRewarded: true }, orderBy: { createdAt: "desc" }, take: 200 }),
      db.ledgerEntry.aggregate({ where: { userId: user.id, type: "REFERRAL" }, _sum: { amount: true } }),
      db.refVisit.findUnique({ where: { code: user.referralCode.toLowerCase() } }),
    ]);
    return { code: user.referralCode, count: referred.length, visits: visits?.count ?? 0, lingotesEarned: earned._sum.amount ?? 0, referred };
  })

  // --- My tickets and bingo cards ---
  .get("/me/tickets", async ({ user, set }) => {
    if (!requireUser(user, set)) return { error: "unauthenticated" };
    const [rawTickets, cards, paid] = await Promise.all([
      db.ticket.findMany({ where: { ownerId: user.id }, include: { raffle: { select: RAFFLE_CARD }, win: { select: { position: true } } }, orderBy: { createdAt: "desc" }, take: 3000 }),
      db.bingoCard.findMany({ where: { ownerId: user.id }, include: { raffle: { select: RAFFLE_CARD }, win: { select: { position: true } } }, orderBy: { createdAt: "desc" }, take: 3000 }),
      db.topUp.count({ where: { userId: user.id, status: "PAID" } }),
    ]);
    const row = (x: { id: string; createdAt: Date; comment: string | null; raffle: any; win: { position: number } | null }, number: number) => ({
      id: x.id, number, createdAt: x.createdAt, kind: x.raffle.kind, comment: x.comment,
      raffle: raffleCard(x.raffle), win: x.win && !isRevealing(x.raffle) ? x.win : null,
    });
    const tickets = [...rawTickets.map((x) => row(x, x.number)), ...cards.map((x) => row(x, x.seq))]
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    // hasPaid gates the "solo Suertudos" raffles in the UI.
    return { tickets, hasPaid: paid > 0 };
  })

  // --- My prizes, with the private claim code (only the owner sees it) ---
  .get("/me/wins", async ({ user, set }) => {
    if (!requireUser(user, set)) return { error: "unauthenticated" };
    const [shows, bingos] = await Promise.all([
      db.winner.findMany({ where: { userId: user.id }, include: { raffle: { select: { ...RAFFLE_CARD, winnersCount: true } }, ticket: { select: { number: true } } } }),
      db.bingoWin.findMany({ where: { userId: user.id }, include: { raffle: { select: RAFFLE_CARD }, card: { select: { seq: true } } } }),
    ]);
    const card = (r: any) => ({ slug: r.slug, title: r.title, image: r.images?.[0] ?? null, prizeValue: r.prizeValue });
    const wins = [
      ...shows.filter((w) => !isRevealing(w.raffle)).map((w) => ({
        id: w.id, kind: "SHOW", position: w.position, prizeStatus: w.prizeStatus, claimCode: w.claimCode, number: w.ticket.number,
        // With several winners the raffle's value is the total, not this prize.
        valueCents: w.raffle.winnersCount > 1 ? null : w.raffle.prizeValue,
        drawnAt: w.raffle.drawnAt, createdAt: w.createdAt, raffle: card(w.raffle),
      })),
      ...bingos.filter((w) => !isRevealing(w.raffle)).map((w) => ({
        id: w.id, kind: "BINGO", position: w.position, prizeStatus: w.prizeStatus, claimCode: w.claimCode, number: w.card.seq,
        valueCents: w.shareUsd, drawnAt: w.raffle.drawnAt, createdAt: w.createdAt, raffle: card(w.raffle),
      })),
    ].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return { wins };
  })

  .get("/me/orders", async ({ user, set }) => {
    if (!requireUser(user, set)) return { error: "unauthenticated" };
    const orders = await db.order.findMany({
      where: { userId: user.id },
      include: { raffle: { select: { slug: true, title: true, kind: true } }, tickets: { select: { number: true } }, bingoCards: { select: { seq: true } } },
      orderBy: { createdAt: "desc" }, take: 200,
    });
    return { orders };
  });

import { Elysia, t } from "elysia";
import { db } from "../../db";
import { adminOnly } from "./guard";
import { logAdmin } from "../../lib/adminLog";
import { bustRafflesCache } from "../../lib/rafflesCache";
import { bustBingo } from "../../lib/bingoLive";
import { freshCards } from "../bingo";
import { lockRaffle } from "../../lib/draw";
import { countBots, TESTBOT_PREFIX, testbotEmail } from "../../lib/testbots";

const bust = (slug: string) => { bustRafflesCache(); bustBingo(slug); };
const LONG = { timeout: 60_000 };

export const adminBingo = new Elysia({ name: "admin-bingo", prefix: "/admin" })
  .use(adminOnly)

  // REHEARSAL: fill a bingo with synthetic players. No orders, no lingotes, so
  // metrics stay clean. Undo with /bingo-testclean.
  .post("/raffles/:id/bingo-testfill", async ({ params, body, set, actor }) => {
    const res = await db.$transaction(async (tx) => {
      const raffle = await lockRaffle(tx, { id: params.id });
      if (!raffle || raffle.kind !== "BINGO") return { error: "not_bingo" };
      if (raffle.status !== "OPEN") return { error: "not_open" };
      const existing = await tx.bingoCard.findMany({ where: { raffleId: raffle.id }, select: { key: true, seq: true, owner: { select: { role: true, email: true } } } });
      if (existing.some((c) => c.owner.role !== "ADMIN" && !c.owner.email.startsWith(TESTBOT_PREFIX))) return { error: "has_real_players" };
      const want = Math.min(body.count ?? raffle.totalTickets, raffle.totalTickets - existing.length);
      if (want <= 0) return { slug: raffle.slug, created: 0, players: 0, totalCards: existing.length };
      const players = Math.max(1, Math.min(body.players ?? 6, want));
      const ids: string[] = [];
      for (let i = 0; i < players; i++) {
        const email = testbotEmail(raffle.id, i);
        const u = await tx.user.upsert({
          where: { email }, update: {},
          create: { email, emailVerified: new Date(), nickname: `Jugador de prueba ${i + 1}`, emailAlerts: false, referralCode: `BOT${raffle.id.slice(-6).toUpperCase()}${i}` },
          select: { id: true },
        });
        ids.push(u.id);
      }
      let seq = existing.reduce((m, c) => Math.max(m, c.seq), 0);
      const cards = freshCards(want, new Set(existing.map((c) => c.key)));
      await tx.bingoCard.createMany({ data: cards.map((c, i) => ({ raffleId: raffle.id, ownerId: ids[i % players], seq: ++seq, cols: c.cols as any, key: c.key })) });
      return { slug: raffle.slug, created: cards.length, players, totalCards: existing.length + cards.length };
    }, LONG);
    if ("error" in res) { set.status = 422; return res; }
    logAdmin(actor, "bingo.testfill", res.slug, res);
    bust(res.slug!);
    return { ok: true, ...res };
  }, { body: t.Object({ count: t.Optional(t.Integer({ minimum: 1, maximum: 1000 })), players: t.Optional(t.Integer({ minimum: 1, maximum: 50 })) }) })

  // Remove every synthetic player of a bingo and all their cards and wins.
  .post("/raffles/:id/bingo-testclean", async ({ params, set, actor }) => {
    const raffle = await db.raffle.findUnique({ where: { id: params.id }, select: { id: true, slug: true } });
    if (!raffle) { set.status = 404; return { error: "not_found" }; }
    const bots = await db.user.findMany({ where: { email: { startsWith: `${TESTBOT_PREFIX}${raffle.id}.` } }, select: { id: true } });
    const ids = bots.map((b) => b.id);
    const res = await db.$transaction(async (tx) => {
      const wins = await tx.bingoWin.deleteMany({ where: { OR: [{ userId: { in: ids } }, { card: { ownerId: { in: ids } } }] } });
      const cards = await tx.bingoCard.deleteMany({ where: { ownerId: { in: ids } } });
      const users = await tx.user.deleteMany({ where: { id: { in: ids } } });
      return { wins: wins.count, cards: cards.count, users: users.count };
    }, LONG);
    logAdmin(actor, "bingo.testclean", raffle.slug, res);
    bust(raffle.slug);
    return { ok: true, ...res };
  })

  // Gift N cards to a real user (no order, no lingotes).
  .post("/raffles/:id/bingo-grant", async ({ params, body, set, actor }) => {
    const u = body.email
      ? await db.user.findUnique({ where: { email: body.email.toLowerCase() }, select: { id: true, email: true } })
      : body.username ? await db.user.findUnique({ where: { username: body.username.toLowerCase() }, select: { id: true, email: true } }) : null;
    if (!u) { set.status = 404; return { error: "user_not_found" }; }
    const res = await db.$transaction(async (tx) => {
      const raffle = await lockRaffle(tx, { id: params.id });
      if (!raffle || raffle.kind !== "BINGO") return { error: "not_bingo" };
      if (raffle.status !== "OPEN") return { error: "not_open" };
      if ((await countBots(tx, raffle.id)) > 0) return { error: "has_test_players" };
      const existing = await tx.bingoCard.findMany({ where: { raffleId: raffle.id }, select: { key: true, seq: true } });
      if (existing.length + body.count > raffle.totalTickets) return { error: "sold_out" };
      let seq = existing.reduce((m, c) => Math.max(m, c.seq), 0);
      const cards = freshCards(body.count, new Set(existing.map((c) => c.key)));
      await tx.bingoCard.createMany({ data: cards.map((c) => ({ raffleId: raffle.id, ownerId: u.id, seq: ++seq, cols: c.cols as any, key: c.key })) });
      return { slug: raffle.slug, granted: cards.length };
    }, LONG);
    if ("error" in res) { set.status = 422; return res; }
    logAdmin(actor, "bingo.grant", res.slug, { to: u.email, count: res.granted });
    bust(res.slug!);
    return { ok: true, granted: res.granted };
  }, { body: t.Object({ email: t.Optional(t.String()), username: t.Optional(t.String()), count: t.Integer({ minimum: 1, maximum: 100 }) }) })

  // Skip to the end of a running reveal. The winner was decided when it was
  // drawn; this only shortens the wait by moving the whole timeline back.
  .post("/raffles/:id/bingo-finish", async ({ params, set, actor }) => {
    const raffle = await db.raffle.findUnique({ where: { id: params.id }, include: { bingoGame: true } });
    const game = raffle?.bingoGame;
    if (!raffle || !game?.endsAt) { set.status = 422; return { error: "no_game" }; }
    const shift = game.endsAt.getTime() - Date.now() + 1000;
    if (shift <= 0) return { ok: true, alreadyFinished: true };
    await db.bingoGame.update({ where: { id: game.id }, data: { startsAt: new Date(game.startsAt.getTime() - shift), endsAt: new Date(game.endsAt.getTime() - shift) } });
    logAdmin(actor, "bingo.finish", raffle.slug);
    bust(raffle.slug);
    return { ok: true, shiftedMs: shift };
  });

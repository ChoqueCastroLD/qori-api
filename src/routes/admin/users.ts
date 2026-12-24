import { Elysia, t } from "elysia";
import type { Prisma } from "@prisma/client";
import { db } from "../../db";
import { adminOnly } from "./guard";
import { logAdmin } from "../../lib/adminLog";
import { applyLedger } from "../../lib/wallet";
import { publishChatDelete } from "../../lib/liveRaffles";
import { forgetChat } from "../chat";
import { cleanText } from "../../lib/chatFilter";
import { REAL_USER } from "../../lib/testbots";

export const findUser = (by: { email?: string; username?: string }) =>
  by.email ? db.user.findUnique({ where: { email: by.email.trim().toLowerCase() } })
    : by.username ? db.user.findUnique({ where: { username: by.username.trim().replace(/^@/, "").toLowerCase() } })
      : Promise.resolve(null);

export const adminUsers = new Elysia({ name: "admin-users", prefix: "/admin" })
  .use(adminOnly)
  // Users with their activity. ?q searches name, handle, email or code;
  // ?shared=1 keeps only accounts that share an IP with another one.
  .get("/users", async ({ query }) => {
    const q = query.q?.trim();
    const like = (v: string) => ({ contains: v, mode: "insensitive" as const });
    const where: Prisma.UserWhereInput = q ? { ...REAL_USER, OR: [{ email: like(q) }, { nickname: like(q) }, { username: like(q) }, { name: like(q) }, { referralCode: q.toUpperCase() }] } : REAL_USER;
    const ipRows = await db.user.findMany({ where: { OR: [{ signupIp: { not: null } }, { lastIp: { not: null } }] }, select: { id: true, signupIp: true, lastIp: true } });
    const byIp = new Map<string, Set<string>>();
    for (const r of ipRows) for (const ip of new Set([r.signupIp, r.lastIp])) if (ip) byIp.set(ip, (byIp.get(ip) ?? new Set()).add(r.id));
    const mates = new Map<string, Set<string>>();
    for (const ids of byIp.values()) if (ids.size > 1) for (const id of ids) mates.set(id, new Set([...(mates.get(id) ?? []), ...ids].filter((x) => x !== id)));

    const users = await db.user.findMany({
      where: query.shared === "1" ? { AND: [where, { id: { in: [...mates.keys()] } }] } : where,
      orderBy: { createdAt: "desc" }, take: 500,
    });
    const ids = users.map((u) => u.id);
    const [tickets, cards, orders, refs, topups, wins, bingoWins] = await Promise.all([
      db.ticket.groupBy({ by: ["ownerId"], where: { ownerId: { in: ids } }, _count: { _all: true } }),
      db.bingoCard.groupBy({ by: ["ownerId"], where: { ownerId: { in: ids } }, _count: { _all: true } }),
      db.order.groupBy({ by: ["userId"], where: { userId: { in: ids }, status: "CONFIRMED" }, _count: { _all: true }, _sum: { costLingotes: true } }),
      db.user.groupBy({ by: ["referredById"], where: { referredById: { in: ids } }, _count: { _all: true } }),
      db.topUp.findMany({ where: { userId: { in: ids }, status: "PAID" }, select: { userId: true, amountUsd: true, method: true } }),
      db.winner.groupBy({ by: ["userId"], where: { userId: { in: ids } }, _count: { _all: true } }),
      db.bingoWin.groupBy({ by: ["userId"], where: { userId: { in: ids } }, _count: { _all: true } }),
    ]);
    const count = (rows: any[], key: string) => new Map<string, number>(rows.map((r) => [r[key], r._count._all]));
    const T = count(tickets, "ownerId"), C = count(cards, "ownerId"), R = count(refs, "referredById"), W = count(wins, "userId"), B = count(bingoWins, "userId");
    const O = new Map(orders.map((o) => [o.userId, o]));
    const P = new Map<string, { count: number; usd: number; methods: Set<string> }>();
    for (const x of topups) {
      const e = P.get(x.userId) ?? { count: 0, usd: 0, methods: new Set<string>() };
      e.count++; e.usd += x.amountUsd; e.methods.add(x.method); P.set(x.userId, e);
    }
    return users.map((u) => {
      const p = P.get(u.id), o = O.get(u.id);
      return {
        id: u.id, email: u.email, nickname: u.nickname, username: u.username, avatarUrl: u.avatarUrl, country: u.country, role: u.role,
        emailVerified: !!u.emailVerified, emailAlerts: u.emailAlerts, viaGoogle: !u.passwordHash, createdAt: u.createdAt, lastSeenAt: u.lastSeenAt,
        balance: u.balance, canChat: u.canChat, canBuy: u.canBuy, buyAttempts: u.buyAttempts, referralCode: u.referralCode,
        ticketsOwned: (T.get(u.id) ?? 0) + (C.get(u.id) ?? 0), wins: (W.get(u.id) ?? 0) + (B.get(u.id) ?? 0),
        orders: o?._count._all ?? 0, lingotesSpent: o?._sum.costLingotes ?? 0, referralsCount: R.get(u.id) ?? 0,
        topupCount: p?.count ?? 0, spentUsd: p?.usd ?? 0, methods: p ? [...p.methods] : [], sharedIp: mates.get(u.id)?.size ?? 0,
      };
    });
  }, { query: t.Object({ q: t.Optional(t.String({ maxLength: 100 })), shared: t.Optional(t.String()) }) })

  // Accounts that share an IP with this one.
  .get("/users/:id/related", async ({ params, set }) => {
    const u = await db.user.findUnique({ where: { id: params.id }, select: { id: true, signupIp: true, lastIp: true } });
    if (!u) { set.status = 404; return { error: "not_found" }; }
    const ips = [u.signupIp, u.lastIp].filter((x): x is string => !!x);
    if (!ips.length) return { related: [] };
    const related = await db.user.findMany({
      where: { id: { not: u.id }, OR: [{ signupIp: { in: ips } }, { lastIp: { in: ips } }] },
      select: { id: true, email: true, nickname: true, createdAt: true, lastSeenAt: true }, take: 50, orderBy: { createdAt: "asc" },
    });
    return { related };
  })

  // Moderation: chat / purchases switches, and renaming an offensive nickname.
  .post("/users/:id/flags", async ({ params, body, set, actor }) => {
    if (!Object.keys(body).length) { set.status = 422; return { error: "no_fields" }; }
    const data = { ...body, ...(body.nickname !== undefined ? { nickname: cleanText(body.nickname) || null } : {}) };
    const u = await db.user.update({ where: { id: params.id }, data }).catch(() => null);
    if (!u) { set.status = 404; return { error: "not_found" }; }
    logAdmin(actor, "user.flags", u.email, body);
    return { ok: true, canChat: u.canChat, canBuy: u.canBuy, nickname: u.nickname };
  }, { body: t.Object({ canChat: t.Optional(t.Boolean()), canBuy: t.Optional(t.Boolean()), nickname: t.Optional(t.String({ maxLength: 40 })) }) })

  // Set a balance to an exact value, as an auditable ledger adjustment.
  .post("/set-balance", async ({ body, set, actor }) => {
    const u = await findUser(body);
    if (!u) { set.status = 404; return { error: "not_found" }; }
    const res = await db.$transaction(async (tx) => {
      // Lock the row first: the difference must be against the current balance.
      const [row] = await tx.$queryRaw<{ balance: number }[]>`SELECT "balance" FROM "User" WHERE "id" = ${u.id} FOR UPDATE`;
      // The panel says what it was looking at: if the person bought or recharged
      // since, setting an absolute amount would take that away from them.
      if (body.expected !== undefined && body.expected !== row.balance) return { error: "balance_changed" as const, balance: row.balance };
      const delta = body.lingotes - row.balance;
      if (delta !== 0) await applyLedger(tx, { userId: u.id, amount: delta, type: "ADJUSTMENT", refType: "admin_set_balance", memo: body.note?.trim() || `Ajuste manual de saldo a ${body.lingotes}` });
      return { before: row.balance, after: body.lingotes };
    });
    if ("error" in res) { set.status = 409; return res; }
    logAdmin(actor, "user.set_balance", u.email, res);
    return { ok: true, ...res };
  }, { body: t.Object({ username: t.Optional(t.String()), email: t.Optional(t.String()), lingotes: t.Integer({ minimum: 0, maximum: 10_000_000 }), expected: t.Optional(t.Integer()), note: t.Optional(t.String({ maxLength: 140 })) }) })

  // Remove a chat message everywhere, live.
  .delete("/chat/:id", async ({ params, set, actor }) => {
    const m = await db.chatMessage.findUnique({ where: { id: params.id }, include: { raffle: { select: { slug: true } } } });
    if (!m) { set.status = 404; return { error: "not_found" }; }
    await db.chatMessage.delete({ where: { id: m.id } });
    forgetChat();
    publishChatDelete(m.raffle.slug, m.id);
    logAdmin(actor, "chat.delete", m.raffle.slug, { nickname: m.nickname, text: m.text });
    return { ok: true };
  })

  .get("/log", async () => db.adminLog.findMany({ orderBy: { createdAt: "desc" }, take: 200 }));

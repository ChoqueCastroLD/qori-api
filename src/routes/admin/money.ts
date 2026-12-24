// Payments, metrics and growth.
import { Elysia, t } from "elysia";
import { db } from "../../db";
import { adminOnly } from "./guard";
import { logAdmin } from "../../lib/adminLog";
import { applyLedger } from "../../lib/wallet";
import { creditTopupIfPending, type FeeBreakdown } from "../../lib/topups";
import { getPayment } from "../../lib/mercadopago";
import { getOrderBreakdown } from "../../lib/paypal";
import { getStatusByCommerce as flowStatusByCommerce } from "../../lib/flow";
import { findUser } from "./users";
import { REAL_USER } from "../../lib/testbots";

const MANUAL = ["CRYPTO", "YAPE", "PLIN", "TRANSFER"];
const DAY = 86_400_000;

/** Ask the processor for the commission of payments credited without it. */
async function backfillFees(): Promise<number> {
  const missing = await db.topUp.findMany({
    where: { status: "PAID", grossAmount: null, method: { in: ["MERCADOPAGO", "PAYPAL", "FLOW"] } }, take: 25, orderBy: { createdAt: "desc" },
  });
  let updated = 0;
  for (const x of missing) {
    try {
      let bd: FeeBreakdown | undefined;
      if (x.method === "FLOW") bd = (await flowStatusByCommerce(x.id))?.breakdown;
      else if (x.providerRef) bd = x.method === "PAYPAL" ? await getOrderBreakdown(x.providerRef) : (await getPayment(x.providerRef))?.breakdown;
      if (bd) { await db.topUp.update({ where: { id: x.id }, data: bd }); updated++; }
    } catch (e) { console.warn("comisión de", x.id, (e as Error).message); }
  }
  return updated;
}

export const adminMoney = new Elysia({ name: "admin-money", prefix: "/admin" })
  .use(adminOnly)
  .get("/metrics", async () => {
    const weekAgo = new Date(Date.now() - 7 * DAY);
    const publicRaffles = { legacy: false, status: { in: ["OPEN", "CLOSED", "DRAWING", "DRAWN"] as any } };
    const [users, verified, new7d, active7d, byStatus, tickets, cards, topups, orders, balance, drawn, offered, wins, bingoWins, pendingWins, pendingBingo, devices, optedOut] = await Promise.all([
      db.user.count({ where: REAL_USER }),
      db.user.count({ where: { ...REAL_USER, emailVerified: { not: null } } }),
      db.user.count({ where: { ...REAL_USER, createdAt: { gte: weekAgo } } }),
      db.user.count({ where: { lastSeenAt: { gte: weekAgo } } }),
      db.raffle.groupBy({ by: ["status"], _count: { _all: true } }),
      db.ticket.count({ where: { ownerId: { not: null } } }),
      db.bingoCard.count(),
      db.topUp.aggregate({ where: { status: "PAID" }, _sum: { amountUsd: true, lingotes: true, feeAmount: true }, _count: { _all: true } }),
      db.order.aggregate({ where: { status: "CONFIRMED" }, _sum: { costLingotes: true, bonusLingotes: true }, _count: { _all: true } }),
      db.user.aggregate({ _sum: { balance: true } }),
      db.raffle.aggregate({ where: { status: "DRAWN", legacy: false }, _sum: { prizeValue: true }, _count: { _all: true } }),
      db.raffle.aggregate({ where: publicRaffles, _sum: { prizeValue: true }, _count: { _all: true } }),
      db.winner.count(), db.bingoWin.count(),
      db.winner.count({ where: { prizeStatus: "PENDING", userId: { not: null }, raffle: { legacy: false } } }),
      db.bingoWin.count({ where: { prizeStatus: "PENDING", user: REAL_USER } }),
      db.pushSubscription.count(),
      db.user.count({ where: { ...REAL_USER, emailAlerts: false } }),
    ]);
    const revenue = topups._sum.amountUsd ?? 0, awarded = drawn._sum.prizeValue ?? 0;
    return {
      users: { total: users, verified, new7d, active7d, optedOut, devices },
      raffles: { byStatus: Object.fromEntries(byStatus.map((g) => [g.status, g._count._all])), drawn: drawn._count._all, offered: offered._count._all },
      tickets: { sold: tickets + cards },
      winners: { total: wins + bingoWins, pending: pendingWins + pendingBingo },
      money: {
        revenueUsdCents: revenue, topups: topups._count._all, prizeAwardedUsdCents: awarded, prizeOfferedUsdCents: offered._sum.prizeValue ?? 0,
        grossMarginUsdCents: revenue - awarded, lingotesSold: topups._sum.lingotes ?? 0, lingotesSpent: orders._sum.costLingotes ?? 0,
        lingotesCirculating: balance._sum.balance ?? 0, orders: orders._count._all,
      },
    };
  })

  // Acquisition + retention: do people come, do they pay, do they come back?
  .get("/growth", async () => {
    const now = Date.now(), since = new Date(now - 30 * DAY);
    const [totalUsers, recent, ordersBy, topupsBy] = await Promise.all([
      db.user.count({ where: REAL_USER }),
      db.user.findMany({ where: { ...REAL_USER, createdAt: { gte: since } }, select: { createdAt: true } }),
      db.order.groupBy({ by: ["userId"], _count: { _all: true } }),
      db.topUp.groupBy({ by: ["userId"], where: { status: "PAID" }, _count: { _all: true }, _sum: { amountUsd: true } }),
    ]);
    const byDay = new Map<string, number>();
    for (const u of recent) { const d = u.createdAt.toISOString().slice(0, 10); byDay.set(d, (byDay.get(d) ?? 0) + 1); }
    const newUsersByDay = Array.from({ length: 30 }, (_, i) => { const date = new Date(now - (29 - i) * DAY).toISOString().slice(0, 10); return { date, count: byDay.get(date) ?? 0 }; });
    const rechargers = topupsBy.length, repeatRechargers = topupsBy.filter((x) => x._count._all >= 2).length;
    return {
      totalUsers, newLast30: recent.length, buyers: ordersBy.length, repeatBuyers: ordersBy.filter((x) => x._count._all >= 2).length, rechargers, repeatRechargers,
      revenueUsd: topupsBy.reduce((s, x) => s + (x._sum.amountUsd ?? 0), 0) / 100,
      conv: { registeredToRecharged: totalUsers ? rechargers / totalUsers : 0, rechargedToRepeat: rechargers ? repeatRechargers / rechargers : 0 },
      newUsersByDay,
    };
  })

  .get("/purchases", async () => {
    await backfillFees();
    const rows = await db.topUp.findMany({ orderBy: { createdAt: "desc" }, take: 300, include: { user: { select: { email: true, nickname: true } } } });
    const purchases = rows.map((x) => {
      const feePct = x.grossAmount ? (x.feeAmount ?? 0) / x.grossAmount : null;
      const feeUsd = feePct != null ? Math.round(x.amountUsd * feePct) : null;
      return {
        id: x.id, createdAt: x.createdAt, confirmedAt: x.confirmedAt, status: x.status, method: x.method, user: x.user, amountUsd: x.amountUsd, lingotes: x.lingotes,
        chargeCurrency: x.chargeCurrency, grossAmount: x.grossAmount, feeAmount: x.feeAmount, netAmount: x.netAmount, feePct, feeUsd, netUsd: feeUsd != null ? x.amountUsd - feeUsd : null,
      };
    });
    const paid = purchases.filter((p) => p.status === "PAID"), withFee = paid.filter((p) => p.feeUsd != null);
    const grossUsd = paid.reduce((s, p) => s + p.amountUsd, 0), feeUsd = withFee.reduce((s, p) => s + p.feeUsd!, 0);
    return {
      purchases,
      totals: {
        count: paid.length, lingotes: paid.reduce((s, p) => s + p.lingotes, 0), grossUsd, feeUsd, netUsd: grossUsd - feeUsd,
        avgFeePct: withFee.length ? withFee.reduce((s, p) => s + p.feePct!, 0) / withFee.length : null, missingFee: paid.length - withFee.length,
      },
    };
  })

  .get("/topups", async ({ query }) => db.topUp.findMany({
    where: { status: query.status ?? "PAID" }, include: { user: { select: { email: true, nickname: true } } }, orderBy: { createdAt: "desc" }, take: 200,
  }), { query: t.Object({ status: t.Optional(t.Union([t.Literal("PAID"), t.Literal("PENDING"), t.Literal("FAILED"), t.Literal("REFUNDED")])) }) })

  // Confirm a MANUAL top-up. Never for card gateways: those settle on their
  // own, and confirming by hand could credit money that never arrived.
  .post("/topups/:id/confirm", async ({ params, user, set, actor }) => {
    const x = await db.topUp.findUnique({ where: { id: params.id } });
    if (!x) { set.status = 404; return { error: "not_found" }; }
    if (x.status === "PAID") return { ok: true, already: true };
    if (!MANUAL.includes(x.method)) { set.status = 422; return { error: "not_a_manual_method" }; }
    const credited = await creditTopupIfPending(x.id, { memoLabel: "Recarga manual", confirmedById: user?.id });
    if (credited) logAdmin(actor, "topup.confirm", x.id, { amountUsd: x.amountUsd, lingotes: x.lingotes });
    return { ok: true, credited };
  })
  .post("/topups/:id/reject", async ({ params, set, actor }) => {
    const { count } = await db.topUp.updateMany({ where: { id: params.id, status: "PENDING" }, data: { status: "FAILED" } });
    if (!count) { set.status = 422; return { error: "not_pending" }; }
    logAdmin(actor, "topup.reject", params.id);
    return { ok: true };
  })

  // Record a payment received off-gateway (transfer, cash) and credit it.
  .post("/topups/direct", async ({ body, set, actor }) => {
    const u = await findUser(body);
    if (!u) { set.status = 404; return { error: "not_found" }; }
    const topup = await db.$transaction(async (tx) => {
      const x = await tx.topUp.create({
        data: {
          userId: u.id, amountUsd: body.amountUsd, lingotes: body.lingotes, method: "DIRECTO", status: "PAID",
          chargeCurrency: "USD", grossAmount: body.amountUsd, feeAmount: 0, netAmount: body.amountUsd, confirmedAt: new Date(),
        },
      });
      await applyLedger(tx, { userId: u.id, amount: body.lingotes, type: "TOPUP", refType: "topup", refId: x.id, memo: `Recarga directa $${(body.amountUsd / 100).toFixed(2)}` });
      return x;
    });
    logAdmin(actor, "topup.direct", u.email, { amountUsd: body.amountUsd, lingotes: body.lingotes });
    return { ok: true, topupId: topup.id, amountUsd: body.amountUsd, lingotes: body.lingotes };
  }, { body: t.Object({ email: t.Optional(t.String()), username: t.Optional(t.String()), amountUsd: t.Integer({ minimum: 1, maximum: 10_000_000 }), lingotes: t.Integer({ minimum: 1, maximum: 1_000_000 }) }) })

  .get("/orders", async () => db.order.findMany({
    include: { user: { select: { email: true, nickname: true } }, raffle: { select: { title: true, slug: true } }, tickets: { select: { number: true } }, bingoCards: { select: { seq: true } } },
    orderBy: { createdAt: "desc" }, take: 200,
  }));

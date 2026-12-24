import { Elysia, t } from "elysia";
import { db } from "../db";
import { withUser } from "./auth";
import { applyLedger, InsufficientFundsError } from "../lib/wallet";
import { sendEmail, purchaseEmail } from "../lib/email";
import { publishSold } from "../lib/liveRaffles";
import { bustRafflesCache } from "../lib/rafflesCache";
import { lockRaffle } from "../lib/draw";
import { limited, LIMITS } from "../lib/rateLimit";
import { pickMany } from "../lib/random";
import { payReferral } from "../lib/referrals";
import { cleanText, maskOffensive } from "../lib/chatFilter";

/** Tells one purchase from another. The browser repeats it when it never got
 * our answer, and then gets the same tickets instead of buying again. */
export const REQUEST_ID = t.Optional(t.String({ pattern: "^[A-Za-z0-9-]{8,64}$" }));

const KNOWN = ["raffle_not_found", "raffle_not_open", "raffle_blocked", "sold_out", "per_user_limit", "requires_paid_user"];

export const buy = new Elysia({ name: "buy" }).use(withUser).post(
  "/raffles/:slug/buy",
  async ({ user, params, body, set }) => {
    if (!user) { set.status = 401; return { error: "unauthenticated" }; }
    if (limited(`buy:${user.id}`, LIMITS.buyPerUser)) { set.status = 429; return { error: "too_fast" }; }
    const { quantity } = body;
    // Count every attempt (even failures) for admin visibility.
    void db.user.update({ where: { id: user.id }, data: { buyAttempts: { increment: 1 } } }).catch(() => {});
    if (user.canBuy === false) { set.status = 403; return { error: "buy_disabled" }; }

    try {
      const result = await db.$transaction(async (tx) => {
        // Holding the row lock serializes purchases per raffle and guarantees
        // the state below is current: no selling into a sealed or cancelled one.
        const raffle = await lockRaffle(tx, { slug: params.slug });
        if (!raffle || raffle.kind !== "SHOW") throw new Error("raffle_not_found");
        const done = body.requestId ? await tx.order.findUnique({ where: { userId_requestId: { userId: user.id, requestId: body.requestId } }, include: { tickets: { select: { number: true } } } }) : null;
        if (done) return { repeated: true as const, orderId: done.id, numbers: done.tickets.map((x) => x.number).sort((a, b) => a - b) };
        if (raffle.blocked) throw new Error("raffle_blocked");
        if (raffle.status !== "OPEN" || (raffle.closesAt && raffle.closesAt.getTime() <= Date.now())) throw new Error("raffle_not_open");

        const taken = await tx.ticket.findMany({ where: { raffleId: raffle.id }, select: { number: true, ownerId: true } });
        if (taken.length + quantity > raffle.totalTickets) throw new Error("sold_out");
        const mine = taken.filter((x) => x.ownerId === user.id).length;
        if (raffle.maxTicketsPerUser && mine + quantity > raffle.maxTicketsPerUser) throw new Error("per_user_limit");
        if (raffle.paidOnly && (await tx.topUp.count({ where: { userId: user.id, status: "PAID" } })) === 0) throw new Error("requires_paid_user");

        // +1 lingote per ticket, ONLY on paid raffles (free entries would mint).
        const cost = raffle.ticketPrice * quantity;
        const bonus = raffle.ticketPrice > 0 ? quantity : 0;
        const order = await tx.order.create({ data: { raffleId: raffle.id, userId: user.id, quantity, costLingotes: cost, bonusLingotes: bonus, requestId: body.requestId } });
        if (cost > 0) {
          await applyLedger(tx, {
            userId: user.id, amount: -cost, type: "TICKET_SPEND", refType: "order", refId: order.id,
            memo: `${quantity} ticket${quantity > 1 ? "s" : ""} de ${raffle.title}`,
          });
        }

        // Random numbers among the free ones.
        const used = new Set(taken.map((x) => x.number));
        const free: number[] = [];
        for (let n = 1; n <= raffle.totalTickets; n++) if (!used.has(n)) free.push(n);
        const numbers = pickMany(free, quantity).sort((a, b) => a - b);
        const comment = maskOffensive(cleanText(body.comment ?? "")).slice(0, 140) || null;
        await tx.ticket.createMany({ data: numbers.map((number) => ({ raffleId: raffle.id, number, orderId: order.id, ownerId: user.id, comment })) });

        if (bonus > 0) {
          await applyLedger(tx, { userId: user.id, amount: bonus, type: "TICKET_BONUS", refType: "order", refId: order.id, memo: `Bono +${bonus} por compra` });
          await payReferral(tx, user.id);
        }
        return { repeated: false as const, orderId: order.id, numbers, title: raffle.title, slug: raffle.slug, closesAt: raffle.closesAt, sold: taken.length + quantity, total: raffle.totalTickets };
      }, { maxWait: 10_000, timeout: 20_000 });

      if (result.repeated) return { ok: true, orderId: result.orderId, numbers: result.numbers };
      bustRafflesCache();
      publishSold(result.slug, result.sold, result.total);
      if (user.email) void sendEmail({ to: user.email, ...purchaseEmail({ title: result.title, numbers: result.numbers, slug: result.slug, kind: "SHOW", closesAt: result.closesAt }) });
      return { ok: true, orderId: result.orderId, numbers: result.numbers };
    } catch (e: any) {
      if (e instanceof InsufficientFundsError) { set.status = 402; return { error: "insufficient_funds" }; }
      if (KNOWN.includes(e?.message)) { set.status = e.message === "raffle_not_found" ? 404 : 422; return { error: e.message }; }
      console.error("buy failed", e);
      set.status = 500;
      return { error: "buy_failed" };
    }
  },
  {
    params: t.Object({ slug: t.String() }),
    body: t.Object({ quantity: t.Integer({ minimum: 1, maximum: 1000 }), comment: t.Optional(t.String({ maxLength: 140 })), requestId: REQUEST_ID }),
  },
);

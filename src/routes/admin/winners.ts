import { Elysia, t } from "elysia";
import { db } from "../../db";
import { adminOnly } from "./guard";
import { logAdmin } from "../../lib/adminLog";
import { applyLedger } from "../../lib/wallet";
import { newClaimCode } from "../../lib/claim";
import { prizeClaimEmail, sendEmail } from "../../lib/email";
import { isRevealing } from "../../lib/raffleView";
import { REAL_USER } from "../../lib/testbots";

const RAFFLE = {
  slug: true, title: true, prizeValue: true, drawnAt: true, legacy: true, winnersCount: true, kind: true, status: true,
  bingoGame: { select: { endsAt: true } }, show: { select: { startsAt: true, endsAt: true } },
} as const;
const USER = { nickname: true, email: true, username: true } as const;
const statusBody = t.Object({ prizeStatus: t.Union([t.Literal("PENDING"), t.Literal("DELIVERED")]) });

const loadAll = () => Promise.all([
  db.winner.findMany({ include: { raffle: { select: RAFFLE }, ticket: { select: { number: true } }, user: { select: USER } } }),
  db.bingoWin.findMany({ where: { OR: [{ userId: null }, { user: REAL_USER }] }, include: { raffle: { select: RAFFLE }, card: { select: { seq: true } }, user: { select: USER } } }),
]);

export const adminWinners = new Elysia({ name: "admin-winners", prefix: "/admin" })
  .use(adminOnly)
  .get("/winners", async () => {
    const [shows, bingos] = await loadAll();
    const base = (w: (typeof shows)[number] | (typeof bingos)[number]) => ({
      id: w.id, position: w.position, prizeStatus: w.prizeStatus, claimCode: w.claimCode, notifiedAt: w.notifiedAt, deliveredAt: w.deliveredAt, createdAt: w.createdAt,
      email: w.user?.email ?? null, username: w.user?.username ?? null, revealing: isRevealing(w.raffle),
    });
    // With several winners the value of a raffle is the whole pot, not each prize.
    const raffle = (r: any, prizeValue: number, winnersCount = 1) => ({ slug: r.slug, title: r.title, prizeValue, winnersCount, drawnAt: r.drawnAt, legacy: r.legacy });
    return [
      ...shows.map((w) => ({ ...base(w), kind: "SHOW", number: w.ticket.number, ticketNumber: w.ticket.number, shareUsd: null, name: w.name ?? w.user?.nickname ?? null, raffle: raffle(w.raffle, w.raffle.prizeValue, w.raffle.winnersCount) })),
      ...bingos.map((w) => ({ ...base(w), kind: "BINGO", number: w.card.seq, ticketNumber: null, shareUsd: w.shareUsd, name: w.user?.nickname ?? null, raffle: raffle(w.raffle, w.shareUsd) })),
    ].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  })
  .patch("/winners/:id", async ({ params, body, set, actor }) => {
    const w = await db.winner.findUnique({ where: { id: params.id }, include: { raffle: { select: { slug: true } } } });
    if (!w) { set.status = 404; return { error: "not_found" }; }
    await db.winner.update({ where: { id: w.id }, data: { prizeStatus: body.prizeStatus, deliveredAt: body.prizeStatus === "DELIVERED" ? w.deliveredAt ?? new Date() : null } });
    logAdmin(actor, "prize.status", w.raffle.slug, { winner: w.id, to: body.prizeStatus });
    return { ok: true, prizeStatus: body.prizeStatus };
  }, { body: statusBody })
  .patch("/bingo-wins/:id", async ({ params, body, set, actor }) => {
    const w = await db.bingoWin.findUnique({ where: { id: params.id }, include: { raffle: { select: { slug: true } } } });
    if (!w) { set.status = 404; return { error: "not_found" }; }
    await db.bingoWin.update({ where: { id: w.id }, data: { prizeStatus: body.prizeStatus, deliveredAt: body.prizeStatus === "DELIVERED" ? w.deliveredAt ?? new Date() : null } });
    logAdmin(actor, "prize.status", w.raffle.slug, { bingoWin: w.id, to: body.prizeStatus });
    return { ok: true, prizeStatus: body.prizeStatus };
  }, { body: statusBody })

  // Pay a prize in lingotes: credit the balance and mark it delivered. Claiming
  // the PENDING status first makes a double click harmless.
  .post("/winners/:id/deliver-lingotes", async ({ params, body, set, actor }) => {
    const w = await db.winner.findUnique({ where: { id: params.id }, include: { raffle: { select: { slug: true, title: true } } } });
    if (!w) { set.status = 404; return { error: "not_found" }; }
    if (!w.userId) { set.status = 422; return { error: "no_user" }; }
    const credited = await db.$transaction(async (tx) => {
      const claim = await tx.winner.updateMany({ where: { id: w.id, prizeStatus: "PENDING" }, data: { prizeStatus: "DELIVERED", deliveredAt: new Date() } });
      if (claim.count === 0 || (await tx.ledgerEntry.count({ where: { refType: "winner_prize", refId: w.id } })) > 0) return false;
      await applyLedger(tx, { userId: w.userId!, amount: body.lingotes, type: "ADJUSTMENT", refType: "winner_prize", refId: w.id, memo: `Premio de ${w.raffle.title}` });
      return true;
    });
    if (credited) logAdmin(actor, "prize.lingotes", w.raffle.slug, { winner: w.id, lingotes: body.lingotes });
    return credited ? { ok: true, credited: body.lingotes } : { ok: true, already: true };
  }, { body: t.Object({ lingotes: t.Integer({ minimum: 1, maximum: 100_000 }) }) })

  // Email the claim code to winners who never got it, tickets and bingo alike.
  // Without ?confirm=SEND it only reports who would receive it.
  .post("/winners/notify", async ({ query, actor }) => {
    const [shows, bingos] = await loadAll();
    const pending = <T extends { notifiedAt: Date | null; prizeStatus: string; user: { email: string } | null; raffle: any }>(w: T) =>
      !w.notifiedAt && w.prizeStatus !== "DELIVERED" && !!w.user?.email && !w.raffle.legacy && !isRevealing(w.raffle);
    const targets = [
      ...shows.filter(pending).map((w) => ({
        email: w.user!.email, raffle: w.raffle.title,
        send: async () => {
          const code = w.claimCode ?? (await newClaimCode());
          const ok = await sendEmail({ to: w.user!.email, ...prizeClaimEmail({ title: w.raffle.title, slug: w.raffle.slug, detail: `Tu ticket #${w.ticket.number}`, valueCents: w.raffle.winnersCount > 1 ? 0 : w.raffle.prizeValue, codes: [code] }) });
          if (ok) await db.winner.update({ where: { id: w.id }, data: { notifiedAt: new Date(), claimCode: code } });
          return ok;
        },
      })),
      ...bingos.filter(pending).map((w) => ({
        email: w.user!.email, raffle: w.raffle.title,
        send: async () => {
          const code = w.claimCode ?? (await newClaimCode());
          const ok = await sendEmail({ to: w.user!.email, ...prizeClaimEmail({ title: w.raffle.title, slug: w.raffle.slug, detail: `Tu tarjeta ${w.card.seq}`, valueCents: w.shareUsd, codes: [code] }) });
          if (ok) await db.bingoWin.update({ where: { id: w.id }, data: { notifiedAt: new Date(), claimCode: code } });
          return ok;
        },
      })),
    ];
    if (query.confirm !== "SEND") return { dryRun: true, count: targets.length, recipients: targets.map(({ email, raffle }) => ({ email, raffle })) };
    let sent = 0;
    for (const x of targets) if (await x.send()) sent++;
    logAdmin(actor, "prize.notify", null, { sent, attempted: targets.length });
    return { ok: true, sent, attempted: targets.length };
  }, { query: t.Object({ confirm: t.Optional(t.String()), dryRun: t.Optional(t.String()) }) });

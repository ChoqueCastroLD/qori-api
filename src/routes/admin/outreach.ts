// Messages to the community: raffle announcements, free-form notices, gifts.
// Anything that reaches everybody needs ?confirm=SEND; without it the endpoint
// only says how many people would receive it.
import { Elysia, t } from "elysia";
import { db } from "../../db";
import { adminOnly } from "./guard";
import { logAdmin } from "../../lib/adminLog";
import { announcementEmail, promoTo, raffleEventPromoEmail, sendBatch, sendEmail, type Mail } from "../../lib/email";
import { applyLedger } from "../../lib/wallet";
import { push } from "../../lib/push";
import { REAL_USER } from "../../lib/testbots";
import { safeNext } from "../../lib/redirect";

const audience = () => db.user.findMany({
  where: { emailAlerts: true, ...REAL_USER }, select: { id: true, email: true },
});
const reach = async () => ({ emails: (await audience()).length, devices: await db.pushSubscription.count() });

async function broadcast(mail: Mail): Promise<{ sent: number; total: number }> {
  const users = await audience();
  return { sent: await sendBatch(await Promise.all(users.map((u) => promoTo(u, mail)))), total: users.length };
}

const query = t.Object({ confirm: t.Optional(t.String()), test: t.Optional(t.String({ format: "email" })) });

export const adminOutreach = new Elysia({ name: "admin-outreach", prefix: "/admin" })
  .use(adminOnly)
  // Announce a raffle, by email and push, with everything taken from it.
  .post("/raffles/:id/promo-email", async ({ params, query, set, actor }) => {
    const r = await db.raffle.findUnique({ where: { id: params.id } });
    if (!r) { set.status = 404; return { error: "not_found" }; }
    const mail = raffleEventPromoEmail({ ...r, image: r.images[0] ?? null });
    if (query.test) return { ok: await sendEmail({ to: query.test, ...mail }), test: true, subject: mail.subject };
    if (r.status !== "OPEN") { set.status = 422; return { error: "not_open" }; }
    if (query.confirm !== "SEND") return { dryRun: true, count: (await reach()).emails, ...(await reach()), subject: mail.subject };
    const free = r.ticketPrice === 0;
    const devices = await push("all", { title: free ? "Nuevo sorteo gratis" : "Nuevo sorteo", body: r.title, url: `/sorteos/${r.slug}`, image: r.images[0] ?? null, tag: `new-${r.slug}` }, 12 * 3600);
    const res = await broadcast(mail);
    logAdmin(actor, "outreach.raffle", r.slug, { ...res, devices });
    return { ok: true, ...res, devices };
  }, { query })

  // A notice written by hand.
  .post("/announce", async ({ body, query, set, actor }) => {
    if (body.ctaUrl && !/^https:\/\/qori\.cc(\/|$)/.test(body.ctaUrl) && !safeNext(body.ctaUrl)) { set.status = 422; return { error: "invalid_url" }; }
    const ctaUrl = body.ctaUrl?.startsWith("/") ? `${process.env.WEB_ORIGIN || "https://qori.cc"}${body.ctaUrl}` : body.ctaUrl;
    const mail = announcementEmail({ ...body, ctaUrl });
    if (query.test) return { ok: await sendEmail({ to: query.test, ...mail }), test: true, subject: mail.subject };
    if (query.confirm !== "SEND") return { dryRun: true, count: (await reach()).emails, ...(await reach()), subject: mail.subject };
    const res = await broadcast(mail);
    logAdmin(actor, "outreach.announce", null, { subject: body.subject, ...res });
    return { ok: true, ...res };
  }, {
    query,
    body: t.Object({
      subject: t.String({ minLength: 3, maxLength: 150 }), heading: t.String({ minLength: 3, maxLength: 150 }), text: t.String({ minLength: 3, maxLength: 5000 }),
      ctaLabel: t.Optional(t.String({ maxLength: 60 })), ctaUrl: t.Optional(t.String({ maxLength: 300 })), imageUrl: t.Optional(t.String({ maxLength: 500 })),
    }),
  })

  // Gift lingotes to everyone. Safe to repeat: each user gets a `tag` once.
  .post("/gift-all", async ({ body, query, actor }) => {
    const users = await db.user.findMany({ where: REAL_USER, select: { id: true } });
    const already = new Set((await db.ledgerEntry.findMany({ where: { refType: "promo", refId: body.tag }, select: { userId: true } })).map((l) => l.userId));
    const targets = users.filter((u) => !already.has(u.id));
    if (query.confirm !== "SEND") return { dryRun: true, users: targets.length, alreadyGifted: already.size, amount: body.lingotes, costUsd: (targets.length * body.lingotes) / 10, tag: body.tag };
    let credited = 0;
    for (const u of targets) {
      try {
        // Checked again with the person locked: two tabs sending it at once.
        const given = await db.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${u.id} FOR UPDATE`;
          if (await tx.ledgerEntry.findFirst({ where: { userId: u.id, refType: "promo", refId: body.tag }, select: { id: true } })) return false;
          await applyLedger(tx, { userId: u.id, amount: body.lingotes, type: "ADJUSTMENT", refType: "promo", refId: body.tag, memo: body.note ?? "Regalo de qori" });
          return true;
        });
        if (given) credited++;
      } catch (e) { console.error("gift-all", u.id, e); }
    }
    logAdmin(actor, "outreach.gift", body.tag, { lingotes: body.lingotes, credited });
    return { ok: true, credited, skipped: users.length - credited, total: users.length };
  }, { query: t.Object({ confirm: t.Optional(t.String()) }), body: t.Object({ lingotes: t.Integer({ minimum: 1, maximum: 1000 }), tag: t.String({ minLength: 3, maxLength: 60 }), note: t.Optional(t.String({ maxLength: 140 })) }) });

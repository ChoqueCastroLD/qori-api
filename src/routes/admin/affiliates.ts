// Brand partners, paid in cash per VALID referral (someone they brought who
// spent real money), plus the traffic behind every ?ref code.
import { Elysia, t } from "elysia";
import { db } from "../../db";
import { adminOnly } from "./guard";
import { logAdmin } from "../../lib/adminLog";
import { suertudoSet } from "../../lib/suertudo";

const PAYOUT_PER_VALID_CENTS = 50; // $0.50 each ($5 per 10)
const CODE = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])?$/;

async function codeProblem(code: string, exceptId?: string): Promise<{ status: number; error: string } | null> {
  if (!CODE.test(code)) return { status: 422, error: "invalid_code" };
  const [brand, user] = await Promise.all([
    db.affiliate.findFirst({ where: { code, ...(exceptId ? { id: { not: exceptId } } : {}) }, select: { id: true } }),
    db.user.findUnique({ where: { referralCode: code.toUpperCase() }, select: { id: true } }),
  ]);
  return brand || user ? { status: 409, error: "code_taken" } : null;
}

export const adminAffiliates = new Elysia({ name: "admin-affiliates", prefix: "/admin" })
  .use(adminOnly)
  .get("/affiliates", async () => {
    const [rows, users] = await Promise.all([
      db.affiliate.findMany({ orderBy: { createdAt: "desc" } }),
      db.user.findMany({ where: { affiliateId: { not: null } }, select: { id: true, affiliateId: true } }),
    ]);
    const [paid, visits] = await Promise.all([
      suertudoSet(users.map((u) => u.id)),
      db.refVisit.findMany({ where: { code: { in: rows.map((a) => a.code) } } }),
    ]);
    const V = new Map(visits.map((v) => [v.code, v.count]));
    return rows.map((a) => {
      const mine = users.filter((u) => u.affiliateId === a.id);
      const validRefs = mine.filter((u) => paid.has(u.id)).length;
      const earned = validRefs * PAYOUT_PER_VALID_CENTS;
      return {
        id: a.id, code: a.code, name: a.name, note: a.note, active: a.active, createdAt: a.createdAt,
        visits: V.get(a.code) ?? 0, signups: mine.length, validRefs, earnedUsdCents: earned, paidUsdCents: a.paidUsd, owedUsdCents: Math.max(0, earned - a.paidUsd),
      };
    });
  })
  .post("/affiliates", async ({ body, set, actor }) => {
    const code = body.code.trim().toLowerCase();
    const bad = await codeProblem(code);
    if (bad) { set.status = bad.status; return { error: bad.error }; }
    const a = await db.affiliate.create({ data: { code, name: body.name.trim(), note: body.note?.trim() || null } });
    logAdmin(actor, "affiliate.create", a.code);
    return { ok: true, id: a.id, code: a.code };
  }, { body: t.Object({ code: t.String({ maxLength: 40 }), name: t.String({ minLength: 1, maxLength: 100 }), note: t.Optional(t.String({ maxLength: 500 })) }) })
  .patch("/affiliates/:id", async ({ params, body, set, actor }) => {
    const code = body.code?.trim().toLowerCase();
    if (code !== undefined) {
      const bad = await codeProblem(code, params.id);
      if (bad) { set.status = bad.status; return { error: bad.error }; }
    }
    const a = await db.affiliate.update({
      where: { id: params.id }, data: { code, name: body.name?.trim(), note: body.note === undefined ? undefined : body.note.trim() || null, active: body.active },
    }).catch(() => null);
    if (!a) { set.status = 404; return { error: "not_found" }; }
    logAdmin(actor, "affiliate.edit", a.code, body);
    return { ok: true, code: a.code };
  }, { body: t.Object({ code: t.Optional(t.String({ maxLength: 40 })), name: t.Optional(t.String({ maxLength: 100 })), note: t.Optional(t.String({ maxLength: 500 })), active: t.Optional(t.Boolean()) }) })
  .post("/affiliates/:id/payout", async ({ params, body, set, actor }) => {
    const cents = Math.round(body.usd * 100);
    const a = await db.affiliate.update({ where: { id: params.id }, data: { paidUsd: { increment: cents } } }).catch(() => null);
    if (!a) { set.status = 404; return { error: "not_found" }; }
    logAdmin(actor, "affiliate.payout", a.code, { cents });
    return { ok: true, paidUsdCents: a.paidUsd };
  }, { body: t.Object({ usd: t.Number({ exclusiveMinimum: 0, maximum: 100_000 }) }) })
  .get("/affiliates/:id", async ({ params, set }) => {
    const a = await db.affiliate.findUnique({ where: { id: params.id } });
    if (!a) { set.status = 404; return { error: "not_found" }; }
    const users = await db.user.findMany({ where: { affiliateId: a.id }, select: { id: true, nickname: true, email: true, username: true, createdAt: true }, orderBy: { createdAt: "desc" } });
    const spent = new Map((await db.topUp.groupBy({ by: ["userId"], where: { userId: { in: users.map((u) => u.id) }, status: "PAID" }, _sum: { amountUsd: true } })).map((r) => [r.userId, r._sum.amountUsd ?? 0]));
    return {
      affiliate: { id: a.id, code: a.code, name: a.name, note: a.note, active: a.active, paidUsdCents: a.paidUsd },
      users: users.map(({ id, ...u }) => ({ ...u, valid: spent.has(id), spentUsdCents: spent.get(id) ?? 0 })),
    };
  })

  // Every code with visits, classified, with its funnel. Unknown ones matched
  // nobody: usually a link shared with a typo.
  .get("/referral-stats", async () => {
    const [totalUsers, viaAffiliate, viaUser, visits, coded] = await Promise.all([
      db.user.count(),
      db.user.count({ where: { affiliateId: { not: null } } }),
      db.user.count({ where: { referredById: { not: null } } }),
      db.refVisit.findMany({ orderBy: { count: "desc" }, take: 300 }),
      db.user.findMany({ where: { refCode: { not: null } }, select: { id: true, refCode: true, affiliateId: true, referredById: true } }),
    ]);
    const paid = await suertudoSet(coded.map((u) => u.id));
    const codes = [...new Set([...visits.map((v) => v.code), ...coded.map((u) => u.refCode!)])];
    const [brands, owners] = await Promise.all([
      db.affiliate.findMany({ where: { code: { in: codes } }, select: { code: true } }),
      db.user.findMany({ where: { referralCode: { in: codes.map((c) => c.toUpperCase()) } }, select: { referralCode: true } }),
    ]);
    const B = new Set(brands.map((a) => a.code)), U = new Set(owners.map((u) => u.referralCode.toLowerCase())), V = new Map(visits.map((v) => [v.code, v.count]));
    const topVisits = codes.map((code) => {
      const mine = coded.filter((u) => u.refCode === code);
      return { code, type: B.has(code) ? "affiliate" : U.has(code) ? "user" : "unknown", visits: V.get(code) ?? 0, registrations: mine.length, referidos: mine.filter((u) => paid.has(u.id)).length };
    }).sort((a, b) => b.referidos - a.referidos || b.registrations - a.registrations || b.visits - a.visits);
    const unknown = topVisits.filter((x) => x.type === "unknown" && x.registrations > 0).map((x) => ({ code: x.code, count: x.registrations, bought: x.referidos, visits: x.visits }));
    return {
      totalUsers, withCode: coded.length, viaAffiliate, viaUser, unknownTotal: coded.filter((u) => !u.affiliateId && !u.referredById).length,
      totalVisits: visits.reduce((s, v) => s + v.count, 0), unknown, topVisits,
    };
  });

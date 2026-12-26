// Public leaderboards, referral tracking and exchange rates.
import { Elysia, t } from "elysia";
import { db } from "../db";
import { suertudoSet } from "../lib/suertudo";
import { looksOf } from "../lib/looks";
import { getRates } from "../lib/fx";
import { clientCountry, clientIp } from "../lib/net";
import { limited, LIMITS } from "../lib/rateLimit";
import { cleanRef } from "../lib/referrals";
import { memo } from "../lib/memo";

const minuteCache = (set: any) => { set.headers["cache-control"] = "public, max-age=60, s-maxage=60"; };

// Suertudos (people who recharged with real money) by current balance.
const topSuertudos = memo(60_000, async () => {
  const paid = await db.topUp.findMany({ where: { status: "PAID" }, distinct: ["userId"], select: { userId: true } });
  const top = await db.user.findMany({
    where: { id: { in: paid.map((p) => p.userId) } }, orderBy: { balance: "desc" }, take: 10,
    select: { id: true, username: true, nickname: true, avatarUrl: true, balance: true },
  });
  const looks = await looksOf(top.map((u) => u.id));
  return { suertudos: top.map((u, i) => ({ rank: i + 1, username: u.username, nickname: u.nickname, avatarUrl: u.avatarUrl, lingotes: u.balance, look: looks.get(u.id) })) };
});

// Users and brands ranked by valid referrals (people who actually paid), with
// the whole funnel: visits -> sign-ups -> referrals.
const topReferrers = memo(60_000, async () => {
  const refUsers = await db.user.findMany({
    where: { OR: [{ referredById: { not: null } }, { affiliateId: { not: null } }] },
    select: { id: true, referredById: true, affiliateId: true },
  });
  const paid = await suertudoSet(refUsers.map((u) => u.id));
  const tally = (key: "referredById" | "affiliateId") => {
    const reg = new Map<string, number>(), ok = new Map<string, number>();
    for (const u of refUsers) {
      const id = u[key];
      if (!id) continue;
      reg.set(id, (reg.get(id) ?? 0) + 1);
      if (paid.has(u.id)) ok.set(id, (ok.get(id) ?? 0) + 1);
    }
    return { reg, ok };
  };
  const byUser = tally("referredById"), byBrand = tally("affiliateId");
  const [users, brands] = await Promise.all([
    db.user.findMany({ where: { id: { in: [...byUser.reg.keys()] } }, select: { id: true, username: true, nickname: true, avatarUrl: true, referralCode: true } }),
    db.affiliate.findMany({ where: { id: { in: [...byBrand.reg.keys()] } }, select: { id: true, code: true, name: true } }),
  ]);
  const codes = [...users.map((u) => u.referralCode.toLowerCase()), ...brands.map((a) => a.code)];
  const visits = new Map((codes.length ? await db.refVisit.findMany({ where: { code: { in: codes } } }) : []).map((v) => [v.code, v.count]));
  const top = [
    ...users.map((u) => ({ type: "user", username: u.username, nickname: u.nickname, avatarUrl: u.avatarUrl, code: null as string | null, name: null as string | null, visitas: visits.get(u.referralCode.toLowerCase()) ?? 0, registros: byUser.reg.get(u.id) ?? 0, referidos: byUser.ok.get(u.id) ?? 0 })),
    ...brands.map((a) => ({ type: "affiliate", username: null, nickname: null, avatarUrl: null, code: a.code, name: a.name, visitas: visits.get(a.code) ?? 0, registros: byBrand.reg.get(a.id) ?? 0, referidos: byBrand.ok.get(a.id) ?? 0 })),
  ]
    .sort((a, b) => b.referidos - a.referidos || b.registros - a.registros || b.visitas - a.visitas)
    .slice(0, 50)
    .map((x, i) => ({ rank: i + 1, ...x }));
  return { top };
});

export const community = new Elysia({ name: "community" })
  // Indicative USD exchange rates, plus the visitor's country so prices can be
  // shown in their own currency without asking.
  .get("/fx", async ({ set, headers }) => {
    const fx = await getRates();
    if (!fx.updatedAt) { set.status = 503; return { error: "no_rates" }; }
    set.headers["cache-control"] = "private, max-age=3600";
    return { ...fx, country: clientCountry(headers) };
  })

  .get("/suertudos/top", ({ set }) => { minuteCache(set); return topSuertudos(); })
  .get("/referrals/top", ({ set }) => { minuteCache(set); return topReferrers(); })

  // Count a visit to a ?ref link (the browser reports each code once), so we
  // can see clicks that never became a registration.
  .post("/public/ref-visit", async ({ body, set, headers }) => {
    set.headers["access-control-allow-origin"] = "*";
    const code = cleanRef(body.code);
    if (!code || limited(`visit:${clientIp(headers)}`, LIMITS.visitPerIp)) return { ok: false };
    await db.refVisit.upsert({ where: { code }, create: { code, count: 1 }, update: { count: { increment: 1 } } });
    return { ok: true };
  }, { body: t.Object({ code: t.String({ maxLength: 40 }) }) })

  // How a referral code is doing: who bought, who only registered, last 7 days.
  .get("/referrals/lookup", async ({ query, set, headers }) => {
    if (limited(`lookup:${clientIp(headers)}`, LIMITS.lookupPerIp)) { set.status = 429; return { found: false, error: "too_many_requests" }; }
    const code = cleanRef(query.code);
    if (!code) return { found: false };
    const aff = await db.affiliate.findUnique({ where: { code } });
    const u = aff ? null : await db.user.findUnique({ where: { referralCode: code.toUpperCase() }, select: { id: true, username: true, nickname: true, avatarUrl: true } });
    if (!aff && !u) return { found: false };
    const owner = aff
      ? { name: aff.name, code: aff.code, avatarUrl: null, username: null }
      : { name: u!.nickname, code: code.toUpperCase(), avatarUrl: u!.avatarUrl, username: u!.username };
    const [visit, referred] = await Promise.all([
      db.refVisit.findUnique({ where: { code } }),
      db.user.findMany({
        where: aff ? { affiliateId: aff.id } : { referredById: u!.id },
        select: { id: true, username: true, nickname: true, avatarUrl: true, createdAt: true }, orderBy: { createdAt: "desc" }, take: 500,
      }),
    ]);
    const paid = await suertudoSet(referred.map((r) => r.id));
    const strip = ({ id: _id, ...rest }: (typeof referred)[number]) => rest;
    const daily = Array.from({ length: 7 }, (_, i) => ({ date: new Date(Date.now() - (6 - i) * 86_400_000).toISOString().slice(0, 10), total: 0, bought: 0 }));
    for (const r of referred) {
      const d = daily.find((x) => x.date === r.createdAt.toISOString().slice(0, 10));
      if (d) { d.total++; if (paid.has(r.id)) d.bought++; }
    }
    const bought = referred.filter((r) => paid.has(r.id));
    return {
      found: true, type: aff ? "affiliate" : "user", owner, visits: visit?.count ?? 0, count: referred.length,
      boughtCount: bought.length, bought: bought.map(strip), notBought: referred.filter((r) => !paid.has(r.id)).map(strip), daily,
    };
  }, { query: t.Object({ code: t.Optional(t.String({ maxLength: 40 })) }) });

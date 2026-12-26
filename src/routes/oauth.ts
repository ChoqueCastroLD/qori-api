// Coming in with an account from somewhere else: Google, or Capibara Traductor,
// our sister site. Both work the same way: we send them off with a random state
// in a cookie, and they come back with a code that only this server can exchange.
import { Elysia, t } from "elysia";
import type { User } from "@prisma/client";
import { db } from "../db";
import { claimAccount, uniqueReferralCode, type RequestMeta } from "../lib/auth";
import { CAPIBARA, capibaraOn, capibaraUser, consentUrl, type CapibaraUser } from "../lib/capibara";
import { cleanText } from "../lib/chatFilter";
import { isAllowedEmailDomain } from "../lib/emailDomains";
import { renewLook } from "../lib/looks";
import { clientIp, fetchWithTimeout } from "../lib/net";
import { limited, LIMITS } from "../lib/rateLimit";
import { safeNext } from "../lib/redirect";
import { cleanRef, resolveRef } from "../lib/referrals";
import { COOKIE, cookieText, displayName, metaOf, openSession, withUser } from "./auth";

const WEB_ORIGIN = process.env.WEB_ORIGIN || "http://localhost:4321";
const START = { query: t.Object({ ref: t.Optional(t.String()), next: t.Optional(t.String()) }) };
const BACK = { query: t.Object({ code: t.Optional(t.String()), state: t.Optional(t.String()), error: t.Optional(t.String()) }, { additionalProperties: true }) };

/** On the way out: where to land afterwards and who invited this person, in
 * cookies. The site also keeps the invite in one, which is the fallback when the
 * link lost it: most people sign up this way, so this is where referrals are
 * won or lost. Returns the state they have to come back with. */
function depart(cookie: any, query: { next?: string; ref?: string }): string {
  const short = { ...COOKIE, maxAge: 600 }, state = crypto.randomUUID();
  const next = safeNext(query.next), ref = cleanRef(query.ref) ?? cleanRef(cookieText(cookie["qori_ref"]?.value));
  if (next) cookie["qori_oauth_next"].set({ value: next, ...short }); else cookie["qori_oauth_next"].remove();
  if (ref) cookie["qori_oauth_ref"].set({ value: ref, ...short }); else cookie["qori_oauth_ref"].remove();
  cookie["qori_oauth_state"].set({ value: state, ...short });
  return state;
}
/** Back here. The cookies are good for one use. `code` is empty if they said no, took too long or the state isn't ours. */
function arrive(cookie: any, query: { code?: string; state?: string }): { next: string | null; refCode: string | null; code: string; state: string } {
  const state = cookieText(cookie["qori_oauth_state"]?.value);
  const next = safeNext(cookieText(cookie["qori_oauth_next"]?.value)), refCode = cleanRef(cookieText(cookie["qori_oauth_ref"]?.value));
  for (const c of ["qori_oauth_state", "qori_oauth_ref", "qori_oauth_next"]) cookie[c].remove();
  return { next, refCode, code: query.code && state && query.state === state ? query.code : "", state: state ?? "" };
}
const landing = (created: boolean, next: string | null): string => (created && (next ?? "/") === "/" ? "/sorteos?bienvenida=1" : next ?? "/");

export const oauth = new Elysia({ name: "oauth" })
  .use(withUser)

  // Which of these doors are open, so the site only shows the ones that lead somewhere.
  .get("/auth/doors", ({ set }) => {
    set.headers["cache-control"] = "public, max-age=60";
    return { google: !!process.env.GOOGLE_CLIENT_ID && !!process.env.GOOGLE_REDIRECT_URI, capibara: capibaraOn() };
  })

  // --- Google ---
  .get("/auth/google", ({ cookie, set, query }) => {
    const clientId = process.env.GOOGLE_CLIENT_ID, redirectUri = process.env.GOOGLE_REDIRECT_URI;
    set.status = 302;
    if (!clientId || !redirectUri) { set.headers.location = `${WEB_ORIGIN}/entrar?oauth=unavailable`; return; }
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.search = new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri, response_type: "code", scope: "openid email profile", state: depart(cookie, query), prompt: "select_account" }).toString();
    set.headers.location = url.toString();
  }, START)
  .get("/auth/google/callback", async ({ query, cookie, set, request }) => {
    const back = (path: string) => { set.status = 302; set.headers.location = `${WEB_ORIGIN}${path}`; };
    const clientId = process.env.GOOGLE_CLIENT_ID, clientSecret = process.env.GOOGLE_CLIENT_SECRET, redirectUri = process.env.GOOGLE_REDIRECT_URI;
    if (!clientId || !clientSecret || !redirectUri) return back("/entrar?oauth=unavailable");
    const { next, refCode, code } = arrive(cookie, query);
    if (!code) return back(`/entrar?oauth=${query.error === "access_denied" ? "cancelled" : "failed"}`);

    let profile: { id: string; email: string; name?: string; picture?: string; verified_email?: boolean };
    try {
      const tokenRes = await fetchWithTimeout("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirectUri, grant_type: "authorization_code" }),
      });
      if (!tokenRes.ok) throw new Error(`token ${tokenRes.status}`);
      const { access_token } = (await tokenRes.json()) as { access_token: string };
      const infoRes = await fetchWithTimeout("https://www.googleapis.com/oauth2/v2/userinfo", { headers: { authorization: `Bearer ${access_token}` } });
      if (!infoRes.ok) throw new Error(`userinfo ${infoRes.status}`);
      profile = await infoRes.json() as typeof profile;
    } catch (e) {
      console.error("google oauth", (e as Error).message);
      return back("/entrar?oauth=failed");
    }
    // Accounts are linked by email, so an address Google hasn't verified must
    // never open an existing account that uses it.
    if (!profile.id || !profile.email || profile.verified_email !== true) return back("/entrar?oauth=unverified");

    const meta = metaOf(request.headers);
    const { user, created } = await findOrCreate("google", { id: profile.id, email: profile.email.trim().toLowerCase(), name: profile.name, picture: profile.picture }, refCode, meta);
    await openSession(cookie, user, meta);
    return back(landing(created, next));
  }, BACK)

  // --- Capibara Traductor. Signed in already, the same trip links the two accounts. ---
  .get("/auth/capibara", ({ cookie, set, query }) => {
    set.status = 302;
    set.headers.location = capibaraOn() ? consentUrl(depart(cookie, query)) : `${WEB_ORIGIN}/entrar?oauth=capibara_unavailable`;
  }, START)
  .get("/auth/capibara/callback", async ({ query, cookie, user: me, set, request }) => {
    const back = (path: string) => { set.status = 302; set.headers.location = `${WEB_ORIGIN}${path}`; };
    const { next, refCode, code, state } = arrive(cookie, query);
    const no = (why: string) => back(me ? `/cuenta?tab=ajustes&capibara=${why}` : `/entrar?oauth=capibara_${why}`);
    if (!capibaraOn()) return no("unavailable");
    if (!code || limited(`capibara:${clientIp(request.headers)}`, LIMITS.loginPerIp)) return no("failed");
    let who: CapibaraUser;
    try { who = await capibaraUser(code, state); } catch (e) { console.error("capibara oauth", (e as Error).message); return no("failed"); }

    if (me) {
      if (!(await link(me.id, who))) return no("taken");
      if (!me.avatarUrl && who.avatarUrl) await db.user.update({ where: { id: me.id }, data: { avatarUrl: who.avatarUrl } });
      return back(next ?? "/cuenta?tab=ajustes&capibara=ok");
    }
    const meta = metaOf(request.headers), known = await db.oAuthAccount.findUnique({ where: keyOf(CAPIBARA, who.id), include: { user: true } });
    let user = known?.user, created = false;
    if (!user) {
      // The first time an email opens an account, or gets into the one that
      // already uses it: it has to be proved theirs, and one we take.
      if (!who.verified) return no("unverified");
      if (!isAllowedEmailDomain(who.email) && !(await db.user.count({ where: { email: who.email } }))) return no("email");
      ({ user, created } = await findOrCreate(CAPIBARA, { id: who.id, email: who.email, name: who.name, picture: who.avatarUrl }, refCode, meta));
    }
    await link(user.id, who);
    await openSession(cookie, user, meta);
    return back(landing(created, next));
  }, BACK)

  // How the link is going, for the account page: it's also the moment to look for a new style.
  .get("/me/capibara", async ({ user, set }) => {
    if (!user) { set.status = 401; return { error: "unauthenticated" }; }
    set.headers["cache-control"] = "no-store";
    if (!capibaraOn()) return { on: false, linked: null };
    await renewLook(user.id, 20_000);
    const row = await db.oAuthAccount.findFirst({ where: { provider: CAPIBARA, userId: user.id }, select: { handle: true, look: true } });
    return { on: true, linked: row && { handle: row.handle, look: row.look } };
  })
  .delete("/me/capibara", async ({ user, set }) => {
    if (!user) { set.status = 401; return { error: "unauthenticated" }; }
    // Never close the only door somebody has into their account.
    if (!user.passwordHash && !(await db.oAuthAccount.count({ where: { userId: user.id, provider: { not: CAPIBARA } } }))) { set.status = 409; return { error: "last_door" }; }
    await db.oAuthAccount.deleteMany({ where: { userId: user.id, provider: CAPIBARA } });
    return { ok: true };
  });

const keyOf = (provider: string, id: string) => ({ provider_providerAccountId: { provider, providerAccountId: id } });

/** One Capibara account per person here, and one person per Capibara account. False if it's already somebody else's. */
async function link(userId: string, who: CapibaraUser): Promise<boolean> {
  const row = await db.oAuthAccount.upsert({
    where: keyOf(CAPIBARA, who.id), update: { handle: who.handle },
    create: { provider: CAPIBARA, providerAccountId: who.id, userId, handle: who.handle },
  });
  if (row.userId !== userId) return false;
  await db.oAuthAccount.deleteMany({ where: { provider: CAPIBARA, userId, id: { not: row.id } } });
  await renewLook(userId);
  return true;
}

interface Profile { id: string; email: string; name?: string; picture?: string | null; }
/** The person behind an account of `provider`, by the email it has proved. */
async function findOrCreate(provider: string, p: Profile, refCode: string | null, meta: RequestMeta): Promise<{ user: User; created: boolean }> {
  // Two taps on "Continue" come back twice at once: the second finds what the first one made.
  try { return await openAccount(provider, p, refCode, meta); } catch (e: any) { if (e?.code !== "P2002") throw e; return openAccount(provider, p, refCode, meta); }
}
async function openAccount(provider: string, p: Profile, refCode: string | null, meta: RequestMeta): Promise<{ user: User; created: boolean }> {
  const linked = await db.oAuthAccount.findUnique({ where: keyOf(provider, p.id), include: { user: true } });
  if (linked) return { user: linked.user, created: false };

  const attribution = await resolveRef(refCode);
  const referralCode = await uniqueReferralCode();
  return db.$transaction(async (tx) => {
    const existing = await tx.user.findUnique({ where: { email: p.email } });
    const user = existing ?? await tx.user.create({
      data: {
        email: p.email,
        emailVerified: new Date(),
        name: p.name ? cleanText(p.name) : null,
        nickname: displayName(p.name),
        avatarUrl: p.picture,
        country: meta.country,
        referralCode,
        ...attribution,
        refCode,
        signupIp: meta.ip,
      },
    });
    // Nobody had proved they own this address until now: whoever set the account up may have left it as a trap.
    if (existing && !existing.emailVerified) await claimAccount(tx, existing.id, null);
    await tx.oAuthAccount.create({ data: { provider, providerAccountId: p.id, userId: user.id } });
    return { user, created: !existing };
  });
}

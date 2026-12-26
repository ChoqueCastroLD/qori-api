import { Elysia, t } from "elysia";
import type { User } from "@prisma/client";
import { db } from "../db";
import {
  claimAccount, createSession, destroySession, hashPassword, sessionFromToken, sha256Hex, SESSION_COOKIE, uniqueReferralCode, verifyPassword, type RequestMeta,
} from "../lib/auth";
import { sendEmail, verificationEmail, verificationCodeEmail, passwordResetEmail, passwordChangedEmail } from "../lib/email";
import { makeEmailToken, verifyEmailToken, makeScopedToken, verifyScopedToken, peekTokenUserId } from "../lib/emailToken";
import { isAllowedEmailDomain } from "../lib/emailDomains";
import { cleanRef, resolveRef } from "../lib/referrals";
import { CAPIBARA } from "../lib/capibara";
import { looksOf } from "../lib/looks";
import { clientCountry, clientIp } from "../lib/net";
import { limited, isLimited, resetLimit, LIMITS } from "../lib/rateLimit";
import { randomDigits } from "../lib/random";
import { cleanText, isOffensive } from "../lib/chatFilter";

const WEB_ORIGIN = process.env.WEB_ORIGIN || "http://localhost:4321";
const isProd = process.env.NODE_ENV === "production";

const codeHashFor = (code: string, email: string) => sha256Hex(`${code}:${email}`);
export const metaOf = (headers: Headers): RequestMeta => ({ userAgent: headers.get("user-agent"), ip: clientIp(headers), country: clientCountry(headers) });
export const cookieText = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** Public display name for a new account; never an insult from day one. */
export const displayName = (raw: string | null | undefined): string | null => {
  const name = cleanText(raw ?? "").slice(0, 40);
  return name && !isOffensive(name) ? name : null;
};

export function publicUser(u: User) {
  return {
    id: u.id,
    email: u.email,
    name: u.name,
    nickname: u.nickname,
    username: u.username,
    usernameChangedAt: u.usernameChangedAt,
    avatarUrl: u.avatarUrl,
    country: u.country,
    role: u.role,
    balance: u.balance,
    referralCode: u.referralCode,
    emailVerified: !!u.emailVerified,
    emailAlerts: u.emailAlerts,
    hasPassword: !!u.passwordHash,
  };
}

const onlyThroughCapibara = async (userId: string): Promise<boolean> => {
  const doors = await db.oAuthAccount.findMany({ where: { userId }, select: { provider: true } });
  return doors.length > 0 && doors.every((d) => d.provider === CAPIBARA);
};

export const COOKIE = { httpOnly: true, secure: isProd, sameSite: "lax" as const, path: "/" };

/**
 * Session plugin: resolves `user` (or null) from the session cookie. Named, so
 * Elysia dedupes it: every route plugin can `.use(withUser)` and share one
 * resolution per request.
 */
export const withUser = new Elysia({ name: "with-user" }).derive({ as: "global" }, async ({ cookie }) => {
  const session = await sessionFromToken(cookie[SESSION_COOKIE]?.value);
  return { user: session?.user ?? null, sessionId: session?.id ?? null };
});

export async function openSession(cookie: any, user: User, meta: RequestMeta) {
  if (!user.country && meta.country) await db.user.update({ where: { id: user.id }, data: { country: meta.country } }).catch(() => {});
  const { token, expiresAt } = await createSession(user.id, meta);
  cookie[SESSION_COOKIE].set({ value: token, ...COOKIE, expires: expiresAt });
}

export const auth = new Elysia({ name: "auth" })
  .use(withUser)

  // --- Step 1: request a verification code (no account exists yet) ---
  .post("/auth/request-code", async ({ body, set, request }) => {
    const email = body.email.trim().toLowerCase();
    if (!isAllowedEmailDomain(email)) { set.status = 422; return { error: "email_domain_not_allowed" }; }
    if (limited(`code-ip:${clientIp(request.headers)}`, LIMITS.codePerIp)) { set.status = 429; return { error: "too_many_attempts" }; }
    if (await db.user.findUnique({ where: { email }, select: { id: true } })) { set.status = 409; return { error: "email_taken" }; }
    const prev = await db.emailVerification.findUnique({ where: { email } });
    if (prev && Date.now() - prev.updatedAt.getTime() < 30_000) { set.status = 429; return { error: "too_soon" }; }
    if (limited(`code:${email}`, LIMITS.codePerEmail)) { set.status = 429; return { error: "too_many_attempts" }; }
    const code = randomDigits(6);
    const data = { codeHash: await codeHashFor(code, email), expiresAt: new Date(Date.now() + 15 * 60 * 1000), attempts: 0 };
    await db.emailVerification.upsert({ where: { email }, update: data, create: { email, ...data } });
    const sent = await sendEmail({ to: email, ...verificationCodeEmail(code) });
    if (!sent && isProd) { set.status = 502; return { error: "email_not_sent" }; }
    return { ok: true, sent };
  }, { body: t.Object({ email: t.String({ format: "email", maxLength: 200 }) }) })

  // --- Step 2: register with the emailed code (the account is born verified) ---
  .post("/auth/register", async ({ body, cookie, set, request }) => {
    const email = body.email.trim().toLowerCase();
    const meta = metaOf(request.headers);
    if (!isAllowedEmailDomain(email)) { set.status = 422; return { error: "email_domain_not_allowed" }; }
    if (limited(`guess:${meta.ip}`, LIMITS.codeGuessPerIp)) { set.status = 429; return { error: "too_many_attempts" }; }
    if (await db.user.findUnique({ where: { email }, select: { id: true } })) { set.status = 409; return { error: "email_taken" }; }

    // Spend an attempt BEFORE comparing, so parallel guesses can't share one.
    const spent = await db.emailVerification.updateMany({ where: { email, expiresAt: { gt: new Date() }, attempts: { lt: 5 } }, data: { attempts: { increment: 1 } } });
    const rec = await db.emailVerification.findUnique({ where: { email } });
    if (!rec || rec.expiresAt < new Date()) { set.status = 422; return { error: "code_expired" }; }
    if (spent.count === 0) { set.status = 429; return { error: "too_many_attempts" }; }
    if ((await codeHashFor(body.code, email)) !== rec.codeHash) { set.status = 422; return { error: "invalid_code" }; }
    if (limited(`register:${meta.ip}`, LIMITS.registerPerIp)) { set.status = 429; return { error: "too_many_attempts" }; }

    const refCode = cleanRef(body.ref) ?? cleanRef(cookieText(cookie["qori_ref"]?.value));
    const user = await db.user.create({
      data: {
        email,
        emailVerified: new Date(),
        passwordHash: await hashPassword(body.password),
        name: body.name ? cleanText(body.name) : null,
        nickname: displayName(body.nickname ?? body.name),
        country: body.country?.toUpperCase() ?? meta.country,
        referralCode: await uniqueReferralCode(),
        ...(await resolveRef(refCode)),
        refCode,
        signupIp: meta.ip,
      },
    });
    await db.emailVerification.delete({ where: { email } }).catch(() => {});
    await openSession(cookie, user, meta);
    return { user: publicUser(user) };
  }, {
    body: t.Object({
      email: t.String({ format: "email", maxLength: 200 }),
      code: t.String({ pattern: "^[0-9]{6}$" }),
      password: t.String({ minLength: 8, maxLength: 200 }),
      name: t.Optional(t.String({ maxLength: 100 })),
      nickname: t.Optional(t.String({ maxLength: 40 })),
      country: t.Optional(t.String({ minLength: 2, maxLength: 2 })),
      ref: t.Optional(t.String({ maxLength: 32 })),
    }),
  })

  // --- Verify email (link from the verification email) ---
  .get("/auth/verify-email", async ({ query, set }) => {
    const userId = query.token ? await verifyEmailToken(query.token) : null;
    if (userId) await db.user.update({ where: { id: userId }, data: { emailVerified: new Date() } }).catch(() => {});
    set.status = 302;
    set.headers.location = `${WEB_ORIGIN}/correo-verificado?ok=${userId ? 1 : 0}`;
  }, { query: t.Object({ token: t.Optional(t.String({ maxLength: 300 })) }) })

  .post("/auth/resend-verification", async ({ user, set }) => {
    if (!user) { set.status = 401; return { error: "unauthenticated" }; }
    if (user.emailVerified) return { ok: true, already: true };
    if (limited(`code:${user.email}`, LIMITS.codePerEmail)) { set.status = 429; return { error: "too_soon" }; }
    const link = `${WEB_ORIGIN}/api/auth/verify-email?token=${encodeURIComponent(await makeEmailToken(user.id))}`;
    await sendEmail({ to: user.email, ...verificationEmail(link) });
    return { ok: true };
  })

  // --- Login ---
  .post("/auth/login", async ({ body, cookie, set, request }) => {
    const email = body.email.trim().toLowerCase();
    const meta = metaOf(request.headers);
    // Three layers: this person on this account, this address on any account,
    // and this account from anywhere (high, so nobody can lock a user out).
    const pair = `login:${email}:${meta.ip}`, byIp = `login-ip:${meta.ip}`, byAccount = `login-acc:${email}`;
    if (isLimited(pair, LIMITS.loginPerAccountIp) || isLimited(byIp, LIMITS.loginPerIp) || isLimited(byAccount, LIMITS.loginPerAccount)) {
      set.status = 429;
      return { error: "too_many_attempts" };
    }
    const user = await db.user.findUnique({ where: { email } });
    if (!(await verifyPassword(body.password, user?.passwordHash)) || !user) {
      limited(pair, LIMITS.loginPerAccountIp); limited(byIp, LIMITS.loginPerIp); limited(byAccount, LIMITS.loginPerAccount);
      set.status = 401;
      // Three out of four accounts were created with Google and have no
      // password: tell them which door is theirs instead of "wrong password".
      return { error: !user || user.passwordHash ? "invalid_credentials" : await onlyThroughCapibara(user.id) ? "use_capibara" : "use_google" };
    }
    resetLimit(pair);
    await openSession(cookie, user, meta);
    return { user: publicUser(user) };
  }, { body: t.Object({ email: t.String({ format: "email", maxLength: 200 }), password: t.String({ maxLength: 200 }) }) })

  // --- Forgot password: email a reset link. Always answers ok. ---
  .post("/auth/forgot-password", async ({ body, set, request }) => {
    const email = body.email.trim().toLowerCase();
    if (limited(`forgot:${email}`, { max: 1, windowMs: 60_000 })) { set.status = 429; return { error: "too_soon" }; }
    if (limited(`forgot-ip:${clientIp(request.headers)}`, LIMITS.forgotPerIp)) { set.status = 429; return { error: "too_many_attempts" }; }
    const user = await db.user.findUnique({ where: { email } });
    if (user) {
      // Bound to the current password hash: once it changes, every outstanding
      // link for this account stops working (single use, nothing stored).
      const token = await makeScopedToken(user.id, "pwreset", 30 * 60 * 1000, await sha256Hex(user.passwordHash ?? "none"));
      void sendEmail({ to: user.email, ...passwordResetEmail(`${WEB_ORIGIN}/recuperar?token=${encodeURIComponent(token)}`) });
    }
    return { ok: true };
  }, { body: t.Object({ email: t.String({ format: "email", maxLength: 200 }) }) })

  // --- Reset password with an emailed token: revokes every session. ---
  .post("/auth/reset-password", async ({ body, set, request }) => {
    if (limited(`guess:${clientIp(request.headers)}`, LIMITS.codeGuessPerIp)) { set.status = 429; return { error: "too_many_attempts" }; }
    const candidateId = peekTokenUserId(body.token);
    const user = candidateId ? await db.user.findUnique({ where: { id: candidateId } }) : null;
    const userId = user ? await verifyScopedToken(body.token, "pwreset", await sha256Hex(user.passwordHash ?? "none")) : null;
    if (!user || !userId) { set.status = 422; return { error: "invalid_token" }; }
    const passwordHash = await hashPassword(body.password);
    // The link reached their inbox, which proves the address is theirs.
    if (!user.emailVerified) await db.$transaction((tx) => claimAccount(tx, userId, passwordHash));
    else {
      await db.user.update({ where: { id: userId }, data: { passwordHash } });
      await db.session.deleteMany({ where: { userId } });
    }
    void sendEmail({ to: user.email, ...passwordChangedEmail() });
    return { ok: true };
  }, { body: t.Object({ token: t.String({ maxLength: 300 }), password: t.String({ minLength: 8, maxLength: 200 }) }) })

  // --- Change (or set, for Google accounts) the password while signed in ---
  .post("/auth/change-password", async ({ body, user, sessionId, set, request }) => {
    if (!user) { set.status = 401; return { error: "unauthenticated" }; }
    if (limited(`chpw:${user.id}`, { max: 8, windowMs: 15 * 60_000 }) || limited(`guess:${clientIp(request.headers)}`, LIMITS.codeGuessPerIp)) { set.status = 429; return { error: "too_many_attempts" }; }
    if (user.passwordHash && !(await verifyPassword(body.current ?? "", user.passwordHash))) { set.status = 422; return { error: "wrong_password" }; }
    await db.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword(body.password) } });
    await db.session.deleteMany({ where: { userId: user.id, ...(sessionId ? { id: { not: sessionId } } : {}) } });
    void sendEmail({ to: user.email, ...passwordChangedEmail() });
    return { ok: true };
  }, { body: t.Object({ current: t.Optional(t.String({ maxLength: 200 })), password: t.String({ minLength: 8, maxLength: 200 }) }) })

  // --- Logout ---
  .post("/auth/logout", async ({ cookie }) => {
    await destroySession(cookie[SESSION_COOKIE]?.value);
    cookie[SESSION_COOKIE].remove();
    return { ok: true };
  })
  .post("/auth/logout-others", async ({ user, sessionId, set }) => {
    if (!user) { set.status = 401; return { error: "unauthenticated" }; }
    const { count } = await db.session.deleteMany({ where: { userId: user.id, ...(sessionId ? { id: { not: sessionId } } : {}) } });
    return { ok: true, closed: count };
  })

  // --- Current user (200 with user:null when anonymous, to keep consoles clean) ---
  .get("/auth/me", async ({ user, set }) => {
    set.headers["cache-control"] = "no-store";
    if (!user) return { user: null };
    // "Tickets" everywhere means entries still in play or played: both kinds.
    // A prize only counts once everybody has seen it come out: this number is on
    // every page, and it must not tell the winner before the show does.
    const shown = { lte: new Date() };
    const [tickets, cards, wins, bingoWins, looks] = await Promise.all([
      db.ticket.count({ where: { ownerId: user.id } }),
      db.bingoCard.count({ where: { ownerId: user.id } }),
      db.winner.count({ where: { userId: user.id, prizeStatus: "PENDING", raffle: { legacy: false, OR: [{ show: null }, { show: { endsAt: null } }, { show: { endsAt: shown } }] } } }),
      db.bingoWin.count({ where: { userId: user.id, prizeStatus: "PENDING", raffle: { bingoGame: { endsAt: shown } } } }),
      looksOf([user.id]),
    ]);
    return { user: { ...publicUser(user), ticketCount: tickets + cards, unclaimedPrizes: wins + bingoWins, look: looks.get(user.id) } };
  });

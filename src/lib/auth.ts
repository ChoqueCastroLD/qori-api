import type { Prisma, User } from "@prisma/client";
import { db } from "../db";
import { randomInt } from "./random";

export const SESSION_TTL_DAYS = Number(process.env.SESSION_TTL_DAYS || 30);
export const SESSION_COOKIE = "qori_session";
const DAY = 24 * 60 * 60 * 1000;

// --- Passwords (Argon2id via Bun's built-in, no external dep) ---

export function hashPassword(plain: string): Promise<string> {
  return Bun.password.hash(plain, { algorithm: "argon2id" });
}

/** Constant work whether or not the account exists, so response time doesn't
 * reveal which emails are registered. */
const DUMMY_HASH = Bun.password.hashSync("qori-dummy-password", { algorithm: "argon2id" });
export async function verifyPassword(plain: string, hash: string | null | undefined): Promise<boolean> {
  const ok = await Bun.password.verify(plain, hash ?? DUMMY_HASH).catch(() => false);
  return ok && !!hash;
}

// --- Opaque session tokens ---
// The raw token lives only in the user's cookie; we store its sha256 hash.

function randomToken(bytes = 32): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("hex");
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Buffer.from(digest).toString("hex");
}

export interface RequestMeta { userAgent?: string | null; ip?: string | null; country?: string | null; }

export async function createSession(userId: string, meta: RequestMeta = {}) {
  const token = randomToken();
  const expiresAt = new Date(Date.now() + SESSION_TTL_DAYS * DAY);
  await db.session.create({
    data: { tokenHash: await sha256Hex(token), userId, expiresAt, userAgent: meta.userAgent?.slice(0, 300), ip: meta.ip },
  });
  await db.user.update({
    where: { id: userId },
    data: { lastIp: meta.ip ?? undefined, lastSeenAt: new Date() },
  }).catch(() => {});
  return { token, expiresAt };
}

/** Somebody has just proved that an account's address is theirs, and nobody had
 * until now: it may have been set up by someone else, waiting for them. Every
 * way in it had goes: the password, the sessions, the linked accounts. */
export async function claimAccount(tx: Prisma.TransactionClient, userId: string, passwordHash: string | null): Promise<void> {
  await tx.user.update({ where: { id: userId }, data: { emailVerified: new Date(), passwordHash } });
  await tx.session.deleteMany({ where: { userId } });
  await tx.oAuthAccount.deleteMany({ where: { userId } });
}

/** Resolve the session for a raw cookie value, or null if invalid/expired. */
export async function sessionFromToken(token: unknown): Promise<{ id: string; user: User } | null> {
  if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return null;
  const session = await db.session.findUnique({ where: { tokenHash: await sha256Hex(token) }, include: { user: true } });
  if (!session) return null;
  if (session.expiresAt < new Date()) {
    await db.session.delete({ where: { id: session.id } }).catch(() => {});
    return null;
  }
  return { id: session.id, user: session.user };
}

export async function destroySession(token: unknown): Promise<void> {
  if (typeof token !== "string") return;
  await db.session.deleteMany({ where: { tokenHash: await sha256Hex(token) } });
}

// --- Referral codes ---

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no ambiguous chars

/** Generate a referral code guaranteed unique in the DB. */
export async function uniqueReferralCode(): Promise<string> {
  for (let i = 0; i < 10; i++) {
    let code = "";
    for (let k = 0; k < 8; k++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    if (!(await db.user.findUnique({ where: { referralCode: code }, select: { id: true } }))) return code;
  }
  throw new Error("could not generate a unique referral code");
}

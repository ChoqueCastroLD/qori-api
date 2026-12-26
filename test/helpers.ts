import { app } from "../src/app";
import { db } from "../src/db";
import { createSession, hashPassword, SESSION_COOKIE } from "../src/lib/auth";
import { applyLedgerStandalone } from "../src/lib/wallet";
import { createCommitment } from "../src/fair";
import { clearLimits } from "../src/lib/rateLimit";
import { bustRafflesCache } from "../src/lib/rafflesCache";
import { forgetStickers } from "../src/lib/stickers";
import { roundAt } from "../src/lib/drand";
import { capibara, mailbox, paypalOrders } from "./setup";
import type { Prisma } from "@prisma/client";

export const HAS_DB = !!process.env.TEST_DATABASE_URL;

/** Empty every table (the name of the database is checked in setup.ts). */
export async function resetDb() {
  const rows = await db.$queryRaw<{ t: string }[]>`SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  // DELETE beats TRUNCATE by far on near-empty tables; skipping the foreign key
  // triggers spares working out the right order.
  await db.$transaction([
    db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
    ...rows.map((r) => db.$executeRawUnsafe(`DELETE FROM "${r.t}"`)),
  ]);
  clearLimits(); bustRafflesCache(); forgetStickers(); mailbox.length = 0; paypalOrders.clear();
  Object.assign(capibara, { codes: new Map(), looks: {}, asked: [], down: false });
}

let n = 0;
export async function makeUser(over: Partial<Prisma.UserUncheckedCreateInput> & { lingotes?: number; password?: string } = {}) {
  const { lingotes = 0, password, ...data } = over;
  const i = ++n;
  const user = await db.user.create({
    data: { email: `u${i}@gmail.com`, nickname: `User ${i}`, referralCode: `CODE${String(i).padStart(4, "0")}`, emailVerified: new Date(), ...(password ? { passwordHash: await hashPassword(password) } : {}), ...data },
  });
  if (lingotes) await applyLedgerStandalone({ userId: user.id, amount: lingotes, type: "ADJUSTMENT", memo: "test" });
  const { token } = await createSession(user.id);
  return { ...user, cookie: `${SESSION_COOKIE}=${token}` };
}

export async function makeRaffle(over: Partial<Prisma.RaffleUncheckedCreateInput> = {}) {
  const { serverSeed, commitment } = await createCommitment();
  const i = ++n;
  return db.raffle.create({
    data: {
      slug: `r-${i}`, title: `Raffle ${i}`, description: "d", prizeValue: 5000, ticketPrice: 5, totalTickets: 100, minTickets: 1, status: "OPEN",
      games: ["ROCKETS", "BOMBS", "ROULETTE"], finale: "ROULETTE", showVersion: 3, commitment, serverSeed, entropySource: "drand",
      closesAt: new Date(Date.now() + 3600_000), ...over,
    },
  });
}

export interface Reply { status: number; body: any; headers: Headers; cookies: string[]; }
export async function call(method: string, path: string, opts: { as?: { cookie: string }; body?: unknown; headers?: Record<string, string>; form?: FormData } = {}): Promise<Reply> {
  const res = await app.handle(new Request(`http://localhost/api${path}`, {
    method,
    headers: { ...(opts.body !== undefined ? { "content-type": "application/json" } : {}), ...(opts.as ? { cookie: opts.as.cookie } : {}), ...opts.headers },
    body: opts.form ?? (opts.body !== undefined ? JSON.stringify(opts.body) : undefined),
  }));
  const text = await res.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* html or empty */ }
  return { status: res.status, body, headers: res.headers, cookies: res.headers.getSetCookie() };
}
export const get = (path: string, opts?: Parameters<typeof call>[2]) => call("GET", path, opts);
export const post = (path: string, body: unknown = {}, opts?: Parameters<typeof call>[2]) => call("POST", path, { body, ...opts });

/** Pretend the drand round a raffle is waiting for has just been emitted. */
export const roundHasPassed = (raffleId: string) => db.raffle.update({ where: { id: raffleId }, data: { drandRound: BigInt(roundAt(Date.now())) } });

/** The balance must always equal the sum of the ledger. */
export async function ledgerIsSound() {
  const bad = await db.$queryRaw<unknown[]>`SELECT u.id FROM "User" u LEFT JOIN (SELECT "userId", SUM(amount) s FROM "LedgerEntry" GROUP BY 1) l ON l."userId" = u.id WHERE u.balance <> COALESCE(l.s, 0) OR u.balance < 0`;
  return bad.length === 0;
}

export { app, capibara, db, mailbox, paypalOrders };

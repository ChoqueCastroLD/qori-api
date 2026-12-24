// Synthetic players for rehearsing a bingo. They must never compete against
// real people, so both directions are blocked: bots can't be added once a real
// player is in, and only admins can join a raffle that has bots.
//
// They are told apart by their domain and nothing else: .test is reserved, so
// nobody can have such an address or sign up with one. (The part before the @
// proves nothing: anyone can open bingobot.whatever@gmail.com.)
import type { Prisma } from "@prisma/client";

const DOMAIN = "@qori.test";
const prefix = (raffleId: string) => `bingobot.${raffleId}.`;
export const testbotEmail = (raffleId: string, i: number) => `${prefix(raffleId)}${i}${DOMAIN}`;
/** Nobody reads those inboxes, and bounces hurt the sender's reputation. */
export const isTestbot = (email: string) => email.endsWith(DOMAIN);

/** Prisma filters: every synthetic player, the ones of a raffle, real people. */
const TESTBOT = { email: { endsWith: DOMAIN } } satisfies Prisma.UserWhereInput;
export const testbotsOf = (raffleId: string) => ({ email: { startsWith: prefix(raffleId), endsWith: DOMAIN } }) satisfies Prisma.UserWhereInput;
export const REAL_USER = { NOT: TESTBOT } satisfies Prisma.UserWhereInput;

export function countBots(tx: Prisma.TransactionClient, raffleId: string): Promise<number> {
  return tx.bingoCard.count({ where: { raffleId, owner: TESTBOT } });
}

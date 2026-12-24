// Synthetic players for rehearsing a bingo. They must never compete against
// real people, so both directions are blocked: bots can't be added once a real
// player is in, and only admins can join a raffle that has bots.
import type { Prisma } from "@prisma/client";

export const TESTBOT_PREFIX = "bingobot.";
const DOMAIN = "@qori.test";
export const testbotEmail = (raffleId: string, i: number) => `${TESTBOT_PREFIX}${raffleId}.${i}${DOMAIN}`;
/** Nobody reads those inboxes, and bounces hurt the sender's reputation. */
export const isTestbot = (email: string) => email.endsWith(DOMAIN);
/** Prisma filter: real people only. */
export const REAL_USER = { NOT: { email: { startsWith: TESTBOT_PREFIX } } } satisfies Prisma.UserWhereInput;

export function countBots(tx: Prisma.TransactionClient, raffleId: string): Promise<number> {
  return tx.bingoCard.count({ where: { raffleId, owner: { email: { startsWith: TESTBOT_PREFIX } } } });
}

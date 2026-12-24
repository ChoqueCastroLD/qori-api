// Referral attribution and reward.
import type { Prisma } from "@prisma/client";
import { db } from "../db";
import { applyLedger } from "./wallet";

/** Lingotes a user earns per referred friend. */
export const REFERRAL_REWARD = 10;

export interface Attribution { referredById: string | null; affiliateId: string | null; }

/** Normalize a ?ref code. Null when it can't be one. */
export function cleanRef(raw: unknown): string | null {
  const code = typeof raw === "string" ? raw.trim() : "";
  return /^[A-Za-z0-9][A-Za-z0-9-]{1,31}$/.test(code) ? code.toLowerCase() : null;
}

/** Resolve a code: a brand's vanity code wins over a user's referral code. */
export async function resolveRef(code: string | null): Promise<Attribution> {
  if (!code) return { referredById: null, affiliateId: null };
  const aff = await db.affiliate.findUnique({ where: { code } });
  if (aff?.active) return { referredById: null, affiliateId: aff.id };
  const referrer = await db.user.findUnique({ where: { referralCode: code.toUpperCase() }, select: { id: true } });
  return { referredById: referrer?.id ?? null, affiliateId: null };
}

/**
 * Pay the referrer, once, when their friend buys into a paid raffle AND has
 * recharged with real money at least once. Counting free entries or gifted
 * lingotes would let one person farm rewards with fake accounts. It is the same
 * definition of a valid referral used for affiliates and the public ranking.
 */
export async function payReferral(tx: Prisma.TransactionClient, buyerId: string): Promise<boolean> {
  const buyer = await tx.user.findUnique({ where: { id: buyerId }, select: { referredById: true, referralRewarded: true } });
  if (!buyer?.referredById || buyer.referralRewarded || buyer.referredById === buyerId) return false;
  if ((await tx.topUp.count({ where: { userId: buyerId, status: "PAID" } })) === 0) return false;
  // The flag flip is the claim: two simultaneous purchases can't both pay.
  const claim = await tx.user.updateMany({ where: { id: buyerId, referralRewarded: false }, data: { referralRewarded: true } });
  if (claim.count === 0) return false;
  await applyLedger(tx, {
    userId: buyer.referredById, amount: REFERRAL_REWARD, type: "REFERRAL",
    refType: "user", refId: buyerId, memo: "Tu referido hizo su primera compra",
  });
  return true;
}

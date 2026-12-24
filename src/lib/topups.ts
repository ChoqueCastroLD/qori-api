import type { TopUp } from "@prisma/client";
import { db } from "../db";
import { applyLedger } from "./wallet";
import { sendEmail, topupApprovedEmail } from "./email";

/** Settlement figures from the processor, in the charge currency's minor units. */
export interface FeeBreakdown {
  chargeCurrency: string;
  grossAmount: number;
  feeAmount: number;
  netAmount: number;
}

/**
 * Credit a top-up's lingotes exactly once. Returns true if THIS call credited.
 *
 * Webhook, browser return and reconciliation can all report the same payment at
 * the same instant. The status flip is the claim: only the call that moves the
 * row to PAID goes on to touch the balance. A partial unique index on the
 * ledger backs this up at the database level.
 *
 * A payment that lands late on a top-up we had given up on (FAILED) is still
 * real money, so it is credited too. REFUNDED ones never are.
 */
export async function creditTopupIfPending(
  topupId: string,
  opts: { providerRef?: string; memoLabel: string; breakdown?: FeeBreakdown; confirmedById?: string },
): Promise<boolean> {
  const topup = await db.$transaction(async (tx): Promise<TopUp | null> => {
    const claim = await tx.topUp.updateMany({
      where: { id: topupId, status: { in: ["PENDING", "FAILED"] } },
      data: {
        status: "PAID",
        confirmedAt: new Date(),
        ...(opts.providerRef ? { providerRef: opts.providerRef } : {}),
        ...(opts.confirmedById ? { confirmedById: opts.confirmedById } : {}),
        ...(opts.breakdown ?? {}),
      },
    });
    if (claim.count === 0) return null;
    const t = await tx.topUp.findUniqueOrThrow({ where: { id: topupId } });
    await applyLedger(tx, {
      userId: t.userId,
      amount: t.lingotes,
      type: "TOPUP",
      refType: "topup",
      refId: t.id,
      memo: `${opts.memoLabel} $${(t.amountUsd / 100).toFixed(2)}`,
    });
    return t;
  });
  if (!topup) return false;

  const user = await db.user.findUnique({ where: { id: topup.userId }, select: { email: true } });
  if (user?.email) void sendEmail({ to: user.email, ...topupApprovedEmail(topup.lingotes, topup.amountUsd) });
  return true;
}

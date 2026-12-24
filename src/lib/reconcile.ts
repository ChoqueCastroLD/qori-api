// Payments that completed at the provider but never reached us: the buyer closed
// the tab before coming back, or a webhook got lost.
import { db } from "../db";
import { settleOrder, type Settlement } from "./paypal";
import { searchApprovedPayment } from "./mercadopago";
import { creditTopupIfPending } from "./topups";

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

/** Wait longer each time: 3 min, 6, 12... up to 6 h between checks. */
export const nextCheckDelay = (checks: number): number => Math.min(6 * HOUR, 3 * MIN * 2 ** Math.min(checks, 10));

/** Credit a settled PayPal order, refusing anything that doesn't add up. */
export async function creditPaypal(orderId: string, s: Settlement): Promise<boolean> {
  if (s.state !== "completed" || !s.topupId) return false;
  const topup = await db.topUp.findUnique({ where: { id: s.topupId }, select: { amountUsd: true, method: true } });
  if (!topup || topup.method !== "PAYPAL") return false;
  if (!s.breakdown || s.breakdown.chargeCurrency !== "USD" || s.breakdown.grossAmount < topup.amountUsd) {
    console.error(`paypal: la orden ${orderId} no cubre la recarga ${s.topupId}; no se acredita`, s.breakdown);
    return false;
  }
  return creditTopupIfPending(s.topupId, { providerRef: orderId, memoLabel: "Recarga PayPal", breakdown: s.breakdown });
}

export async function reconcileTopups(now = Date.now()): Promise<number> {
  const pending = await db.topUp.findMany({
    where: {
      status: "PENDING", method: { in: ["PAYPAL", "MERCADOPAGO"] },
      createdAt: { gt: new Date(now - 3 * DAY), lt: new Date(now - 2 * MIN) },
    },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  let credited = 0;
  for (const t of pending) {
    if (t.checkedAt && now - t.checkedAt.getTime() < nextCheckDelay(t.checks)) continue;
    try {
      if (t.method === "PAYPAL" && t.providerRef) {
        const s = await settleOrder(t.providerRef);
        if (await creditPaypal(t.providerRef, s)) credited++;
      } else if (t.method === "MERCADOPAGO") {
        const pay = await searchApprovedPayment(t.id);
        if (pay && (await creditTopupIfPending(t.id, { providerRef: pay.id, memoLabel: "Recarga MercadoPago" }))) credited++;
      }
    } catch (e) {
      console.warn(`conciliación de ${t.id}:`, (e as Error).message);
    }
    await db.topUp.update({ where: { id: t.id }, data: { checkedAt: new Date(now), checks: { increment: 1 } } }).catch(() => {});
  }
  if (credited) console.log(`conciliación: ${credited} recargas acreditadas`);
  return credited;
}

/**
 * Checkouts nobody finished within a week. FAILED only means "we stopped
 * waiting": if the money ever arrives, creditTopupIfPending still credits it.
 * Ones with an uploaded proof are left for a person to decide.
 */
export async function expireAbandonedTopups(now = Date.now()): Promise<number> {
  const { count } = await db.topUp.updateMany({
    where: { status: "PENDING", proofUrl: null, createdAt: { lt: new Date(now - 7 * DAY) } },
    data: { status: "FAILED" },
  });
  return count;
}

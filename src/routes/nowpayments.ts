import { Elysia } from "elysia";
import { db } from "../db";
import { verifyIpn } from "../lib/nowpayments";
import { creditTopupIfPending } from "../lib/topups";

// NOWPayments Instant Payment Notification (IPN). Verifies the HMAC signature,
// then credits the matching top-up once the payment is fully settled.
export const nowpayments = new Elysia({ name: "nowpayments" }).post("/nowpayments/ipn", async ({ body, headers, set }) => {
  if (!verifyIpn(body, headers["x-nowpayments-sig"])) {
    console.warn("nowpayments: IPN con firma inválida");
    set.status = 401;
    return { error: "bad_signature" };
  }
  const b = body as { order_id?: string; payment_status?: string; payment_id?: number | string; invoice_id?: number | string; price_amount?: number; price_currency?: string };
  if (!b.order_id || (b.payment_status !== "finished" && b.payment_status !== "confirmed")) return { ok: true };
  const topup = await db.topUp.findUnique({ where: { id: String(b.order_id) }, select: { id: true, amountUsd: true, method: true } });
  // The signed invoice must be for this top-up's price.
  if (!topup || topup.method !== "CRYPTO" || String(b.price_currency).toLowerCase() !== "usd" || Math.round(Number(b.price_amount) * 100) < topup.amountUsd) {
    console.error("nowpayments: IPN que no corresponde a la recarga", b.order_id, b.price_amount, b.price_currency);
    return { ok: true, ignored: true };
  }
  await creditTopupIfPending(topup.id, { providerRef: String(b.payment_id ?? b.invoice_id ?? ""), memoLabel: "Recarga cripto" });
  return { ok: true };
});

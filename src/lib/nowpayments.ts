// NOWPayments crypto gateway (hosted invoice → IPN callback → auto-credit).
// Charges in USD; the payer picks USDT/BTC/etc. Non-custodial settlement to the
// merchant wallet configured in the NOWPayments dashboard.
import crypto from "crypto";
import { fetchWithTimeout } from "./net";

const API_KEY = process.env.NOWPAYMENTS_API_KEY || "";
const IPN_SECRET = process.env.NOWPAYMENTS_IPN_SECRET || "";
const WEB_ORIGIN = process.env.WEB_ORIGIN || "https://qori.cc";
const API = "https://api.nowpayments.io/v1";

export function nowpaymentsConfigured(): boolean {
  return !!API_KEY;
}

export async function createInvoice(t: { topupId: string; amountUsd: number }): Promise<{ id: string; url: string }> {
  const res = await fetchWithTimeout(`${API}/invoice`, {
    method: "POST",
    headers: { "x-api-key": API_KEY, "content-type": "application/json" },
    body: JSON.stringify({
      price_amount: t.amountUsd / 100,
      price_currency: "usd",
      order_id: t.topupId,
      order_description: "Recarga de lingotes qori.cc",
      ipn_callback_url: `${WEB_ORIGIN}/api/nowpayments/ipn`,
      success_url: `${WEB_ORIGIN}/recargar?crypto=success`,
      cancel_url: `${WEB_ORIGIN}/recargar?crypto=cancel`,
    }),
  });
  if (!res.ok) throw new Error(`nowpayments invoice ${res.status} ${await res.text().catch(() => "")}`);
  const d = (await res.json()) as any;
  return { id: String(d.id), url: d.invoice_url };
}

const sortDeep = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sortDeep)
    : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortDeep((v as Record<string, unknown>)[k])]))
      : v;
const sortTop = (v: Record<string, unknown>) => Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]]));

// NOWPayments signs the IPN with HMAC-SHA512 over the JSON with its keys sorted.
// Their examples disagree on whether nested objects (the `fee` block) are sorted
// too, so both forms are accepted: each one still needs the shared secret.
export function verifyIpn(body: any, signature: string | undefined): boolean {
  if (!IPN_SECRET || !signature || !body || typeof body !== "object") return false;
  const given = Buffer.from(signature);
  return [sortTop(body), sortDeep(body)].some((form) => {
    const want = Buffer.from(crypto.createHmac("sha512", IPN_SECRET).update(JSON.stringify(form)).digest("hex"));
    return want.length === given.length && crypto.timingSafeEqual(want, given);
  });
}

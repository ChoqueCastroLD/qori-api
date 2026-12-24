// PayPal Orders v2 integration (create -> approve -> capture). Charges in USD.
import type { FeeBreakdown } from "./topups";
import { fetchWithTimeout } from "./net";

const CID = process.env.PAYPAL_CLIENT_ID || "";
const SECRET = process.env.PAYPAL_SECRET || "";
const BASE = process.env.PAYPAL_BASE
  || ((process.env.PAYPAL_ENV || "live") === "sandbox" ? "https://api-m.sandbox.paypal.com" : "https://api-m.paypal.com");
const WEB_ORIGIN = process.env.WEB_ORIGIN || "https://qori.cc";
const TIMEOUT = 15_000;

export function paypalConfigured(): boolean {
  return !!(CID && SECRET);
}

let token: { value: string; until: number } | null = null;
async function accessToken(): Promise<string> {
  if (token && Date.now() < token.until) return token.value;
  const res = await fetchWithTimeout(`${BASE}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      authorization: "Basic " + Buffer.from(`${CID}:${SECRET}`).toString("base64"),
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  }, TIMEOUT);
  if (!res.ok) throw new Error(`paypal_token_failed ${res.status}`);
  const j = (await res.json()) as { access_token: string; expires_in?: number };
  token = { value: j.access_token, until: Date.now() + Math.max(60, (j.expires_in ?? 600) - 120) * 1000 };
  return token.value;
}

async function call(method: "GET" | "POST", path: string, body?: unknown): Promise<{ status: number; data: any }> {
  const res = await fetchWithTimeout(`${BASE}${path}`, {
    method,
    headers: { authorization: `Bearer ${await accessToken()}`, "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }, TIMEOUT);
  if (res.status === 401) token = null;
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

/** Create an order; returns its id and the URL where the buyer approves it. */
export async function createOrder(t: { topupId: string; amountUsd: number }): Promise<{ id: string; url: string }> {
  const { status, data } = await call("POST", "/v2/checkout/orders", {
    intent: "CAPTURE",
    purchase_units: [
      { custom_id: t.topupId, description: "Recarga de lingotes en qori.cc", amount: { currency_code: "USD", value: (t.amountUsd / 100).toFixed(2) } },
    ],
    application_context: {
      brand_name: "qori",
      user_action: "PAY_NOW",
      shipping_preference: "NO_SHIPPING",
      return_url: `${WEB_ORIGIN}/api/paypal/return`,
      cancel_url: `${WEB_ORIGIN}/recargar?pp=cancel`,
    },
  });
  if (status >= 300) throw new Error(`paypal_create_failed ${status}: ${JSON.stringify(data).slice(0, 300)}`);
  const approve = data.links?.find((l: any) => l.rel === "approve" || l.rel === "payer-action");
  if (!approve) throw new Error("paypal_no_approve_link");
  return { id: data.id, url: approve.href };
}

function breakdownFrom(capture: any): FeeBreakdown | undefined {
  const b = capture?.seller_receivable_breakdown;
  const gross = b?.gross_amount ?? capture?.amount;
  if (!gross) return undefined;
  const cents = (a: any) => (a ? Math.round(parseFloat(a.value) * 100) : 0);
  return {
    chargeCurrency: gross.currency_code ?? "USD",
    grossAmount: cents(gross),
    feeAmount: cents(b?.paypal_fee),
    netAmount: b?.net_amount ? cents(b.net_amount) : cents(gross),
  };
}

/**
 * completed     the money is ours
 * pending       PayPal is holding it (review, eCheck): do NOT credit yet
 * not_approved  the buyer hasn't paid
 * gone          unknown or expired order
 */
export type Settlement = { state: "completed" | "pending" | "not_approved" | "gone" | "error"; topupId?: string; breakdown?: FeeBreakdown };

function readOrder(d: any): Settlement {
  const unit = d?.purchase_units?.[0];
  const capture = unit?.payments?.captures?.[0];
  const topupId = capture?.custom_id ?? unit?.custom_id;
  // The ORDER can be COMPLETED while its capture is still PENDING; only the
  // capture tells whether we actually received the money.
  if (capture?.status === "COMPLETED") return { state: "completed", topupId, breakdown: breakdownFrom(capture) };
  if (capture?.status === "PENDING") return { state: "pending", topupId };
  if (capture) return { state: "error", topupId }; // declined, refunded...
  return { state: "not_approved", topupId };
}

/** An answer that says nothing about the payment: a hiccup, a rate limit or
 * our own credentials. Whoever asked must not conclude that it wasn't paid. */
const unknown = (status: number) => status === 401 || status === 408 || status === 429 || status >= 500;

/** What became of an order, without charging anything. Throws if unknown. */
export async function orderState(orderId: string): Promise<Settlement> {
  const { status, data } = await call("GET", `/v2/checkout/orders/${encodeURIComponent(orderId)}`);
  if (status < 300) return readOrder(data);
  if (status === 404) return { state: "gone" };
  if (unknown(status)) throw new Error(`paypal_order_unknown ${status}`);
  return { state: "error" };
}

/** Capture an approved order, or read its result if it was captured before
 * (the buyer reloaded the page, or we crashed right after charging). Throws
 * when PayPal didn't say whether it charged. */
export async function settleOrder(orderId: string): Promise<Settlement> {
  const { status, data } = await call("POST", `/v2/checkout/orders/${encodeURIComponent(orderId)}/capture`, {});
  if (status < 300) return readOrder(data);
  if (status === 404) return { state: "gone" };
  if (unknown(status)) throw new Error(`paypal_capture_unknown ${status}`);
  const issue = data?.details?.[0]?.issue;
  if (issue === "ORDER_ALREADY_CAPTURED") return orderState(orderId);
  if (issue === "ORDER_EXPIRED" || issue === "INVALID_RESOURCE_ID") return { state: "gone" };
  return { state: issue === "ORDER_NOT_APPROVED" ? "not_approved" : "error" };
}

/** Read an order's capture breakdown (to backfill fees). */
export async function getOrderBreakdown(orderId: string): Promise<FeeBreakdown | undefined> {
  const { status, data } = await call("GET", `/v2/checkout/orders/${encodeURIComponent(orderId)}`);
  return status < 300 ? breakdownFrom(data?.purchase_units?.[0]?.payments?.captures?.[0]) : undefined;
}

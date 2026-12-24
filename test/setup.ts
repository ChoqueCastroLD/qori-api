// Test environment: a throwaway database plus local stand-ins for the outside
// world (email, PayPal, drand). Nothing here ever reaches a real service.
//
//   docker run -d --name qori-test-db -e POSTGRES_USER=qori -e POSTGRES_PASSWORD=qori -e POSTGRES_DB=qori -p 55432:5432 postgres:16-alpine
//   TEST_DATABASE_URL=postgresql://qori:qori@127.0.0.1:55432/qori_test bun test
//
// Without TEST_DATABASE_URL only the pure tests run.
const url = process.env.TEST_DATABASE_URL;
if (url && !/_test(\?|$)/.test(url)) throw new Error("TEST_DATABASE_URL debe apuntar a una base que termine en _test: las pruebas borran datos");

export const mailbox: { to: string; subject: string; html: string; headers?: Record<string, string> }[] = [];
export const paypalOrders = new Map<string, { topupId: string; value: string; approved: boolean; capture: "COMPLETED" | "PENDING"; captured: boolean; down?: boolean }>();
/** What the email provider does with the next requests: accept them, or time out after accepting. */
export const provider = { emailFails: 0, seenKeys: [] as (string | null)[] };

const hex = (b: ArrayBuffer) => Buffer.from(b).toString("hex");
const servers = Bun.serve({
  port: 0,
  async fetch(req) {
    const { pathname } = new URL(req.url);
    // --- email
    if (pathname === "/emails" || pathname === "/emails/batch") {
      const key = req.headers.get("idempotency-key"), body = await req.json() as any, seen = !!key && provider.seenKeys.includes(key);
      provider.seenKeys.push(key);
      if (!seen) mailbox.push(...(Array.isArray(body) ? body : [body])); // like the real one: a repeated key isn't sent again
      if (provider.emailFails > 0) { provider.emailFails--; return new Response("upstream timeout", { status: 504 }); }
      return Response.json({ id: "x", data: [] });
    }
    // --- drand: deterministic, and like the real one randomness = sha256(signature)
    const round = pathname.match(/^\/public\/(\d+)$/)?.[1];
    if (round) {
      const signature = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`round-${round}`)));
      return Response.json({ round: Number(round), signature, randomness: hex(await crypto.subtle.digest("SHA-256", Buffer.from(signature, "hex"))) });
    }
    // --- PayPal
    if (pathname === "/v1/oauth2/token") return Response.json({ access_token: "t", expires_in: 3600 });
    if (pathname === "/v2/checkout/orders" && req.method === "POST") {
      const b = await req.json() as any, unit = b.purchase_units[0], id = `ORDER${paypalOrders.size + 1}`;
      paypalOrders.set(id, { topupId: unit.custom_id, value: unit.amount.value, approved: false, capture: "COMPLETED", captured: false });
      return Response.json({ id, links: [{ rel: "approve", href: `https://paypal.test/${id}` }] }, { status: 201 });
    }
    const m = pathname.match(/^\/v2\/checkout\/orders\/([^/]+)(\/capture)?$/);
    if (m) {
      const o = paypalOrders.get(m[1]);
      if (!o) return Response.json({ name: "RESOURCE_NOT_FOUND" }, { status: 404 });
      if (o.down) return Response.json({ name: "INTERNAL_SERVICE_ERROR" }, { status: 503 });
      const view = () => ({
        id: m[1], status: "COMPLETED",
        purchase_units: [{ payments: { captures: [{ status: o.capture, custom_id: o.topupId, amount: { currency_code: "USD", value: o.value }, seller_receivable_breakdown: { gross_amount: { currency_code: "USD", value: o.value }, paypal_fee: { value: "0.35" }, net_amount: { value: (Number(o.value) - 0.35).toFixed(2) } } }] } }],
      });
      if (!m[2]) return Response.json(o.captured ? view() : { id: m[1], status: "CREATED", purchase_units: [{ custom_id: o.topupId }] });
      if (!o.approved) return Response.json({ details: [{ issue: "ORDER_NOT_APPROVED" }] }, { status: 422 });
      if (o.captured) return Response.json({ details: [{ issue: "ORDER_ALREADY_CAPTURED" }] }, { status: 422 });
      o.captured = true;
      return Response.json(view(), { status: 201 });
    }
    return new Response("nope", { status: 404 });
  },
});
const base = `http://127.0.0.1:${servers.port}`;

Object.assign(process.env, {
  DATABASE_URL: url ?? "postgresql://unused",
  WEB_ORIGIN: "https://qori.test", ADMIN_TOKEN: "test-admin-token-0123456789", EMAIL_SECRET: "test-secret",
  RESEND_API_KEY: "test", RESEND_URL: base, DRAND_URLS: base, PAYPAL_BASE: base, PAYPAL_CLIENT_ID: "c", PAYPAL_SECRET: "s",
  NOWPAYMENTS_API_KEY: "", GOOGLE_CLIENT_ID: "g", GOOGLE_CLIENT_SECRET: "g", GOOGLE_REDIRECT_URI: "https://qori.test/api/auth/google/callback",
  DISABLE_SCHEDULER: "1",
});

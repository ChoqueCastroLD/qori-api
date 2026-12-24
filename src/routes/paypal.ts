import { Elysia, t } from "elysia";
import { settleOrder } from "../lib/paypal";
import { creditPaypal } from "../lib/reconcile";

const WEB_ORIGIN = process.env.WEB_ORIGIN ?? "https://qori.cc";

export const paypal = new Elysia({ name: "paypal" })
  // PayPal sends the buyer back here after approving (?token=<orderId>).
  .get("/paypal/return", async ({ query, set }) => {
    const go = (r: string) => { set.status = 302; set.headers.location = `${WEB_ORIGIN}/recargar?pp=${r}`; };
    // A person is looking at this: a bad link still gets a page, never JSON.
    if (!/^[A-Za-z0-9-]{1,64}$/.test(query.token ?? "")) return go("failure");
    try {
      const s = await settleOrder(query.token!);
      if (s.state === "completed") { await creditPaypal(query.token!, s); return go("success"); }
      return go(s.state === "pending" ? "pending" : "failure");
    } catch (e) {
      // The charge may have gone through: reconciliation will pick it up.
      console.error("paypal return", e);
      return go("pending");
    }
  }, { query: t.Object({ token: t.Optional(t.String()), PayerID: t.Optional(t.String()) }) });

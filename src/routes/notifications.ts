// Notification preferences: browser push subscriptions and the email opt-out.
import { Elysia, t } from "elysia";
import { db } from "../db";
import { withUser } from "./auth";
import { verifyScopedToken } from "../lib/emailToken";
import { isPushEndpoint, vapidPublicKey } from "../lib/push";
import { clientIp } from "../lib/net";
import { limited, LIMITS } from "../lib/rateLimit";
import { simplePage } from "../lib/html";

const html = (set: any) => { set.headers["content-type"] = "text/html; charset=utf-8"; };

export const notifications = new Elysia({ name: "notifications" })
  .use(withUser)
  .get("/push/key", async () => ({ key: await vapidPublicKey() }))
  .post("/push/subscribe", async ({ body, user, set, headers }) => {
    if (limited(`push:${clientIp(headers)}`, LIMITS.pushPerIp)) { set.status = 429; return { error: "too_many_requests" }; }
    if (!isPushEndpoint(body.endpoint)) { set.status = 422; return { error: "invalid_endpoint" }; }
    const data = { p256dh: body.keys.p256dh, auth: body.keys.auth, failures: 0, ...(user ? { userId: user.id } : {}) };
    await db.pushSubscription.upsert({ where: { endpoint: body.endpoint }, create: { endpoint: body.endpoint, ...data }, update: data });
    return { ok: true };
  }, {
    body: t.Object({
      endpoint: t.String({ maxLength: 1000 }),
      keys: t.Object({ p256dh: t.String({ pattern: "^[A-Za-z0-9_-]{80,100}=*$" }), auth: t.String({ pattern: "^[A-Za-z0-9_-]{20,30}=*$" }) }),
    }),
  })
  .post("/push/unsubscribe", async ({ body }) => {
    await db.pushSubscription.deleteMany({ where: { endpoint: body.endpoint } });
    return { ok: true };
  }, { body: t.Object({ endpoint: t.String({ maxLength: 1000 }) }) })

  // Email opt-out. GET only shows a page with a button: mail scanners open every
  // link, and that must not unsubscribe anyone. POST does it (this is also the
  // one-click endpoint mail clients call, RFC 8058).
  .get("/email/unsubscribe", async ({ query, set }) => {
    html(set);
    const id = query.token ? await verifyScopedToken(query.token, "unsub") : null;
    if (!id) { set.status = 400; return simplePage("Este enlace ya no sirve", "Entra a tu cuenta para elegir qué correos quieres recibir.", "bad"); }
    return simplePage("¿Dejar de recibir avisos?", `<p>Ya no te escribiremos sobre sorteos nuevos. Seguirás recibiendo lo importante de los sorteos en los que participas, como el aviso si ganas.</p>
      <form method="post"><button style="margin-top:8px;background:#0b1f1a;color:#fff;border:0;border-radius:12px;padding:12px 22px;font-size:15px;font-weight:700;cursor:pointer">Sí, dejar de recibirlos</button></form>`);
  }, { query: t.Object({ token: t.Optional(t.String({ maxLength: 300 })) }) })
  .post("/email/unsubscribe", async ({ query, set }) => {
    html(set);
    const id = query.token ? await verifyScopedToken(query.token, "unsub") : null;
    if (!id) { set.status = 400; return simplePage("Este enlace ya no sirve", "Entra a tu cuenta para elegir qué correos quieres recibir.", "bad"); }
    await db.user.update({ where: { id }, data: { emailAlerts: false } }).catch(() => {});
    return simplePage("Listo", "No te enviaremos más avisos de sorteos nuevos. Puedes volver a activarlos cuando quieras desde tu cuenta.", "ok");
  }, { query: t.Object({ token: t.Optional(t.String({ maxLength: 300 })) }), parse: "none" });

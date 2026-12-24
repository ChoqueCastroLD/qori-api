// Recharging lingotes with real money.
import { Elysia, t } from "elysia";
import type { User } from "@prisma/client";
import { db } from "../db";
import { withUser } from "./auth";
import { createOrder as createPaypalOrder, paypalConfigured } from "../lib/paypal";
import { binanceConfigured, binanceInstructions } from "../lib/binance";
import { nowpaymentsConfigured, createInvoice as createCryptoInvoice } from "../lib/nowpayments";
import { makeScopedToken, verifyScopedToken } from "../lib/emailToken";
import { creditTopupIfPending } from "../lib/topups";
import { sendEmail, yapeReviewEmail } from "../lib/email";
import { readImage, storageConfigured, uploadObject } from "../lib/storage";
import { packageFor, PACKAGES, promoInfo } from "../lib/packages";
import { limited, LIMITS } from "../lib/rateLimit";
import { simplePage, escapeHtml } from "../lib/html";
import { cleanText } from "../lib/chatFilter";

const WEB_ORIGIN = process.env.WEB_ORIGIN || "https://qori.cc";
const REVIEW_EMAIL = process.env.REVIEW_EMAIL || "";
const REVIEW_TTL_MS = 3 * 24 * 60 * 60 * 1000;

function requireUser(user: User | null, set: any): user is User {
  if (!user) { set.status = 401; return false; }
  return true;
}

/** Paid outside any gateway, so a person looks at the receipt. Those that went
 * through one settle on their own: a receipt must never get them approved. */
const isManual = (x: { method: string; providerRef: string | null }) => x.method === "YAPE" || (x.method === "CRYPTO" && !x.providerRef);

/** What the browser needs to know about a top-up (no provider internals). */
const publicTopup = (x: any) => ({
  id: x.id, amountUsd: x.amountUsd, lingotes: x.lingotes, method: x.method, status: x.status,
  providerRef: x.status === "PAID" ? x.providerRef : null, createdAt: x.createdAt, confirmedAt: x.confirmedAt, hasProof: !!x.proofUrl,
});

export const topups = new Elysia({ name: "topups" })
  .use(withUser)
  .get("/topups/packages", () => {
    const promo = promoInfo();
    return {
      ...promo,
      methods: [...(paypalConfigured() ? ["PAYPAL"] : []), ...(nowpaymentsConfigured() || binanceConfigured() ? ["CRYPTO"] : [])],
      packages: PACKAGES.map((a) => ({ amountUsd: a, ...packageFor(a)! })),
    };
  })

  .post("/topups", async ({ user, body, set }) => {
    if (!requireUser(user, set)) return { error: "unauthenticated" };
    if (limited(`topup:${user.id}`, LIMITS.topupPerUser)) { set.status = 429; return { error: "too_many_requests" }; }
    // Only the fixed packages; the bonus is computed here, never by the client.
    const pkg = packageFor(body.amountUsd);
    if (!pkg) { set.status = 422; return { error: "invalid_package" }; }
    // MercadoPago, Yape and Flow are retired: old payments still settle through
    // their webhooks, new ones can't start.
    if (body.method !== "PAYPAL" && body.method !== "CRYPTO") { set.status = 422; return { error: "method_unavailable" }; }
    if (body.method === "PAYPAL" && !paypalConfigured()) { set.status = 503; return { error: "paypal_not_configured" }; }
    if (body.method === "CRYPTO" && !nowpaymentsConfigured() && !binanceConfigured()) { set.status = 503; return { error: "crypto_not_configured" }; }

    const topup = await db.topUp.create({ data: { userId: user.id, amountUsd: body.amountUsd, lingotes: pkg.total, method: body.method, status: "PENDING" } });
    try {
      if (body.method === "CRYPTO" && !nowpaymentsConfigured()) return { topup: publicTopup(topup), crypto: binanceInstructions(topup.amountUsd) };
      const checkout = body.method === "PAYPAL"
        ? await createPaypalOrder({ topupId: topup.id, amountUsd: topup.amountUsd })
        : await createCryptoInvoice({ topupId: topup.id, amountUsd: topup.amountUsd });
      await db.topUp.update({ where: { id: topup.id }, data: { providerRef: checkout.id } });
      return { topup: publicTopup(topup), checkoutUrl: checkout.url };
    } catch (e) {
      console.error(`${body.method} checkout`, e);
      await db.topUp.update({ where: { id: topup.id }, data: { status: "FAILED" } }).catch(() => {});
      set.status = 502;
      return { error: "provider_error" };
    }
  }, { body: t.Object({ amountUsd: t.Integer({ minimum: 100, maximum: 100_000 }), method: t.String({ maxLength: 20 }) }) })

  // Manual crypto deposit: the transaction id or a link to the receipt.
  .post("/topups/:id/proof", async ({ user, params, body, set }) => {
    if (!requireUser(user, set)) return { error: "unauthenticated" };
    const topup = await db.topUp.findUnique({ where: { id: params.id } });
    if (!topup || topup.userId !== user.id) { set.status = 404; return { error: "not_found" }; }
    if (topup.status !== "PENDING") { set.status = 422; return { error: "already_processed" }; }
    if (!isManual(topup)) { set.status = 422; return { error: "not_a_manual_method" }; }
    const updated = await db.topUp.update({ where: { id: topup.id }, data: { proofUrl: cleanText(body.proofUrl) } });
    return { topup: publicTopup(updated) };
  }, { body: t.Object({ proofUrl: t.String({ minLength: 4, maxLength: 500 }) }) })

  // Manual transfer: a screenshot of the payment, reviewed by a person.
  .post("/topups/:id/proof-image", async ({ user, params, body, set }) => {
    if (!requireUser(user, set)) return { error: "unauthenticated" };
    const topup = await db.topUp.findUnique({ where: { id: params.id } });
    if (!topup || topup.userId !== user.id) { set.status = 404; return { error: "not_found" }; }
    if (topup.status !== "PENDING") { set.status = 422; return { error: "already_processed" }; }
    if (!isManual(topup)) { set.status = 422; return { error: "not_a_manual_method" }; }
    if (topup.expiresAt && Date.now() > topup.expiresAt.getTime()) { set.status = 410; return { error: "expired" }; }
    if (!storageConfigured()) { set.status = 503; return { error: "storage_not_configured" }; }
    if (limited(`upload:${user.id}`, LIMITS.uploadPerUser)) { set.status = 429; return { error: "too_many_requests" }; }
    const img = await readImage(body.file);
    if ("error" in img) { set.status = img.error === "too_large" ? 413 : 415; return img; }
    try {
      // Unguessable name: a payment screenshot shows a name and a phone number.
      const url = await uploadObject(`proofs/${topup.id}-${crypto.randomUUID()}.${img.ext}`, img.bytes, img.type);
      await db.topUp.update({ where: { id: topup.id }, data: { proofUrl: url } });
      if (REVIEW_EMAIL) {
        const token = await makeScopedToken(topup.id, "topup_review", REVIEW_TTL_MS);
        await sendEmail({
          to: REVIEW_EMAIL,
          ...yapeReviewEmail({ nickname: user.nickname, email: user.email, amountUsd: topup.amountUsd, amountPen: topup.amountPen ?? 0, proofUrl: url, reviewUrl: `${WEB_ORIGIN}/api/topups/review?token=${encodeURIComponent(token)}`, adminUrl: `${WEB_ORIGIN}/admin` }),
        });
      }
      return { ok: true };
    } catch (e) {
      console.error("proof upload", e);
      set.status = 502;
      return { error: "upload_failed" };
    }
  }, { body: t.Object({ file: t.File() }) })

  // Review from the owner's email. Opening the link only SHOWS the payment:
  // mail scanners follow every link they see, and that must never approve one.
  .get("/topups/review", async ({ query, set }) => {
    set.headers["content-type"] = "text/html; charset=utf-8";
    const topup = await reviewable(query.token);
    if (typeof topup === "string") { set.status = 400; return topup; }
    const btn = (v: string, label: string, bg: string, fg: string) => `<button name="action" value="${v}" style="background:${bg};color:${fg};border:0;border-radius:12px;padding:13px 22px;font-size:15px;font-weight:700;cursor:pointer;margin:4px">${label}</button>`;
    return simplePage("Recarga por validar", `
      <p><strong>${escapeHtml(topup.user.nickname ?? "Usuario")}</strong><br>${escapeHtml(topup.user.email)}</p>
      <p>USD ${(topup.amountUsd / 100).toFixed(2)}${topup.amountPen ? ` · S/ ${(topup.amountPen / 100).toFixed(2)}` : ""}<br>${topup.lingotes} lingotes</p>
      ${topup.proofUrl?.startsWith("https://") ? `<a href="${escapeHtml(topup.proofUrl)}"><img src="${escapeHtml(topup.proofUrl)}" alt="Captura" style="max-width:100%;border-radius:12px;border:1px solid #e1e9e5"></a>` : ""}
      <form method="post" style="margin-top:16px">${btn("accept", "Aprobar y acreditar", "#047857", "#fff")}${btn("reject", "Rechazar", "#fee2e2", "#b91c1c")}</form>`);
  }, { query: t.Object({ token: t.Optional(t.String({ maxLength: 300 })) }) })
  .post("/topups/review", async ({ query, body, set }) => {
    set.headers["content-type"] = "text/html; charset=utf-8";
    const topup = await reviewable(query.token);
    if (typeof topup === "string") { set.status = 400; return topup; }
    if (body.action === "accept") {
      await creditTopupIfPending(topup.id, { memoLabel: "Recarga manual" });
      return simplePage("Recarga aprobada", `Se acreditaron ${topup.lingotes} lingotes y le avisamos al usuario por correo.`, "ok");
    }
    await db.topUp.updateMany({ where: { id: topup.id, status: "PENDING" }, data: { status: "FAILED" } });
    return simplePage("Recarga rechazada", "No se acreditaron lingotes.", "bad");
  }, { query: t.Object({ token: t.Optional(t.String({ maxLength: 300 })) }), body: t.Object({ action: t.Union([t.Literal("accept"), t.Literal("reject")]) }) })

  .get("/topups/mine", async ({ user, set }) => {
    if (!requireUser(user, set)) return { error: "unauthenticated" };
    const rows = await db.topUp.findMany({ where: { userId: user.id }, orderBy: { createdAt: "desc" }, take: 200 });
    return { topups: rows.map(publicTopup) };
  });

/** The pending top-up a review link points to, or the page explaining why not. */
async function reviewable(token: string | undefined) {
  const id = token ? await verifyScopedToken(token, "topup_review") : null;
  if (!id) return simplePage("Enlace inválido o vencido", "Revisa la recarga desde el panel de administración.", "bad");
  const topup = await db.topUp.findUnique({ where: { id }, include: { user: { select: { nickname: true, email: true } } } });
  if (!topup || !isManual(topup)) return simplePage("No encontrada", "Esta recarga no se aprueba a mano.", "bad");
  if (topup.status === "PAID") return simplePage("Ya estaba aprobada", "Esta recarga ya fue acreditada.", "ok");
  if (topup.status !== "PENDING") return simplePage("Ya estaba rechazada", "Esta recarga ya se había rechazado.", "bad");
  return topup;
}

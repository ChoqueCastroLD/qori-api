// Transactional email via Resend. Branded to match qori.cc (white, clean,
// emerald accent, no emojis). The API key is read from env, never committed.
import { escapeHtml } from "./html";
import { makeScopedToken } from "./emailToken";
import { isTestbot } from "./testbots";

const RESEND_API_KEY = process.env.RESEND_API_KEY || "";
const RESEND_URL = process.env.RESEND_URL || "https://api.resend.com"; // overridable for local tests
const EMAIL_FROM = process.env.EMAIL_FROM || "qori <no-reply@qori.cc>";
const WEB_ORIGIN = process.env.WEB_ORIGIN || "https://qori.cc";

export interface Mail { subject: string; html: string; }
export interface Outgoing extends Mail { to: string; headers?: Record<string, string>; }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** POST to Resend, waiting and retrying when it says slow down or hiccups. Every
 * attempt carries the same key, so one that did arrive isn't sent twice. */
async function post(path: string, body: unknown): Promise<boolean> {
  const key = crypto.randomUUID();
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(`${RESEND_URL}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${RESEND_API_KEY}`, "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) return true;
      const text = await res.text().catch(() => "");
      // 409: the previous attempt is still being processed.
      if (res.status !== 429 && res.status !== 409 && res.status < 500) { console.error("Resend rechazó el correo", res.status, text.slice(0, 300)); return false; }
    } catch (e) {
      console.error("Resend no respondió:", (e as Error).message);
    }
    await sleep(700 * 2 ** attempt);
  }
  return false;
}

/** Send one email. Never throws; resolves false when it couldn't be sent. */
export async function sendEmail(mail: Outgoing): Promise<boolean> {
  if (isTestbot(mail.to)) return true;
  if (!RESEND_API_KEY) { console.warn("RESEND_API_KEY no configurada; email omitido:", mail.subject); return false; }
  return post("/emails", { from: EMAIL_FROM, ...mail });
}

/**
 * Send many emails using Resend's batch endpoint (100 per request), paced to
 * stay under its rate limit. Returns how many were accepted.
 */
export async function sendBatch(all: Outgoing[]): Promise<number> {
  const mails = all.filter((m) => !isTestbot(m.to));
  if (!mails.length) return 0;
  if (!RESEND_API_KEY) { console.warn(`RESEND_API_KEY no configurada; ${mails.length} emails omitidos:`, mails[0].subject); return 0; }
  let sent = 0;
  for (let i = 0; i < mails.length; i += 100) {
    const chunk = mails.slice(i, i + 100);
    if (await post("/emails/batch", chunk.map((m) => ({ from: EMAIL_FROM, ...m })))) sent += chunk.length;
    if (i + 100 < mails.length) await sleep(600);
  }
  return sent;
}

/** Address a promotional email to a user, with a working one-click opt-out
 * (Gmail and Yahoo require it for bulk mail; people deserve it anyway). */
export async function promoTo(user: { id: string; email: string }, mail: Mail): Promise<Outgoing> {
  const token = await makeScopedToken(user.id, "unsub", 365 * 24 * 3600 * 1000);
  const url = `${WEB_ORIGIN}/api/email/unsubscribe?token=${encodeURIComponent(token)}`;
  return {
    to: user.email,
    subject: mail.subject,
    html: mail.html.replace("<!--unsub-->", `<br><a href="${url}" style="color:#94a3b8">No quiero recibir avisos de nuevos sorteos</a>`),
    headers: { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
  };
}

// ------------------------------------------------------------------ templates

const INK = "#0b1f1a", MUTED = "#5b6b66", GREEN = "#047857";
const e = escapeHtml;
const usd = (cents: number) => `USD ${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: cents % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
/** "vie 27 dic, 7:00 p. m." in Peru time, always labelled as such by callers. */
export const limaDate = (d: Date) => new Intl.DateTimeFormat("es-PE", { timeZone: "America/Lima", weekday: "long", day: "numeric", month: "long", hour: "numeric", minute: "2-digit", hour12: true }).format(d);

/** Branded HTML shell. `body` is trusted HTML: escape user data before it. */
function template(o: { heading: string; body: string; cta?: { label: string; url: string }; footnote?: string; preheader?: string }): string {
  const cta = o.cta
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:22px"><tr><td style="background:${GREEN};border-radius:12px"><a href="${o.cta.url}" style="display:inline-block;color:#ffffff;text-decoration:none;font-weight:700;font-size:15px;padding:13px 26px">${o.cta.label}</a></td></tr></table>`
    : "";
  const foot = o.footnote ? `<p style="margin:18px 0 0;font-size:13px;color:#8a9994;line-height:1.5">${o.footnote}</p>` : "";
  const pre = o.preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0">${o.preheader}</div>` : "";
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"></head><body style="margin:0;background:#f4f7f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif">${pre}
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f7f5;padding:28px 14px">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border:1px solid #e1e9e5;border-radius:20px">
        <tr><td style="padding:26px 30px 0">
          <a href="${WEB_ORIGIN}" style="text-decoration:none;font-size:21px;font-weight:800;color:${INK};letter-spacing:-.4px"><img src="${WEB_ORIGIN}/logo.png" width="26" height="26" alt="" style="vertical-align:-6px;margin-right:8px;border:0">qori</a>
        </td></tr>
        <tr><td style="padding:10px 30px 30px">
          <h1 style="margin:16px 0 10px;font-size:24px;line-height:1.25;color:${INK};font-weight:800;letter-spacing:-.4px">${o.heading}</h1>
          <div style="font-size:15px;color:${MUTED};line-height:1.6">${o.body}</div>
          ${cta}${foot}
        </td></tr>
      </table>
      <p style="max-width:520px;margin:18px auto 0;font-size:12px;color:#94a3b8;text-align:center;line-height:1.6">
        Sorteos en vivo que puedes comprobar tú mismo. Juega con responsabilidad.<br>
        <a href="${WEB_ORIGIN}" style="color:#94a3b8">qori.cc</a> · ¿Dudas? <a href="mailto:support@qori.cc" style="color:#94a3b8">support@qori.cc</a><!--unsub-->
      </p>
    </td></tr>
  </table></body></html>`;
}

const chips = (nums: number[], prefix = "#") => {
  const shown = nums.slice(0, 40);
  return `<div style="margin-top:12px">${shown.map((n) => `<span style="display:inline-block;background:#eef5f1;border-radius:8px;padding:5px 11px;margin:3px;font-family:ui-monospace,Menlo,Consolas,monospace;font-weight:700;color:${INK}">${prefix}${n}</span>`).join("")}${nums.length > shown.length ? `<span style="font-size:13px"> y ${nums.length - shown.length} más</span>` : ""}</div>`;
};
const box = (html: string) => `<div style="margin:18px 0;padding:16px;border:1px solid #d5e8de;border-radius:14px;background:#f3faf6">${html}</div>`;

// ---- account

export function verificationEmail(link: string): Mail {
  return {
    subject: "Verifica tu correo en qori",
    html: template({
      heading: "Confirma tu correo",
      body: "Bienvenido a qori. Confirma tu correo para asegurar tu cuenta y poder cobrar si ganas.",
      cta: { label: "Verificar mi correo", url: link },
      footnote: "Si no creaste esta cuenta, puedes ignorar este mensaje.",
    }),
  };
}

export function verificationCodeEmail(code: string): Mail {
  return {
    subject: `${code} es tu código de qori`,
    html: template({
      heading: "Tu código de verificación",
      preheader: `Tu código es ${code}. Vence en 15 minutos.`,
      body: `Ingresa este código para crear tu cuenta. Vence en 15 minutos.
        <div style="margin:22px 0 6px;text-align:center"><span style="display:inline-block;font-size:34px;font-weight:800;letter-spacing:10px;color:${INK};background:#eef5f1;border:1px solid #d5e8de;border-radius:14px;padding:14px 14px 14px 24px">${code}</span></div>`,
      footnote: "Nadie de qori te pedirá este código. Si no estás creando una cuenta, ignora este mensaje.",
    }),
  };
}

export function passwordResetEmail(link: string): Mail {
  return {
    subject: "Elige una nueva contraseña en qori",
    html: template({
      heading: "Elige una nueva contraseña",
      body: "Recibimos un pedido para cambiar la contraseña de tu cuenta. El enlace vence en 30 minutos y solo sirve una vez.",
      cta: { label: "Elegir nueva contraseña", url: link },
      footnote: "Si no lo pediste, ignora este mensaje: tu contraseña sigue siendo la misma.",
    }),
  };
}

export function passwordChangedEmail(): Mail {
  return {
    subject: "Cambiaste tu contraseña de qori",
    html: template({
      heading: "Tu contraseña cambió",
      body: "La contraseña de tu cuenta se acaba de cambiar y cerramos tu sesión en los demás dispositivos.",
      footnote: `Si no fuiste tú, <a href="${WEB_ORIGIN}/recuperar" style="color:${GREEN}">recupera tu cuenta ahora</a> y escríbenos a support@qori.cc.`,
    }),
  };
}

export function topupApprovedEmail(lingotes: number, amountUsd: number): Mail {
  return {
    subject: `Recarga confirmada: ${lingotes} lingotes`,
    html: template({
      heading: "Tu recarga ya está en tu saldo",
      body: `Acreditamos <strong style="color:${INK}">${lingotes} lingotes</strong> (${usd(amountUsd)}). Ya puedes usarlos en cualquier sorteo.`,
      cta: { label: "Ver sorteos abiertos", url: `${WEB_ORIGIN}/sorteos` },
      footnote: `Tu recibo está en <a href="${WEB_ORIGIN}/cuenta" style="color:${GREEN}">tu cuenta</a>, en Recargas.`,
    }),
  };
}

// ---- raffles the user is in

export function purchaseEmail(r: { title: string; numbers: number[]; slug: string; kind: string; closesAt: Date | null }): Mail {
  const n = r.numbers.length, bingo = r.kind === "BINGO";
  const what = bingo ? (n === 1 ? "tarjeta" : "tarjetas") : n === 1 ? "ticket" : "tickets";
  return {
    subject: `Ya participas: ${r.title}`,
    html: template({
      heading: "Ya estás participando",
      body: `Tienes ${n} ${what} en <strong style="color:${INK}">${e(r.title)}</strong>.${r.closesAt ? ` Se sortea en vivo el <strong style="color:${INK}">${limaDate(r.closesAt)}</strong> (hora Perú).` : ""}${chips(r.numbers, bingo ? "Tarjeta " : "#")}${bingo ? `<p style="margin:14px 0 0">Tus números se eligieron al azar. Si quieres, puedes cambiarlos hasta 5 minutos antes del sorteo.</p>` : ""}`,
      cta: { label: bingo ? "Ver mis tarjetas" : "Ver el sorteo", url: `${WEB_ORIGIN}/sorteos/${r.slug}` },
      footnote: "Te avisaremos por correo antes de que empiece.",
    }),
  };
}

export function closingSoonEmail(r: { title: string; slug: string; closesAt: Date | null }, minutesLeft: number): Mail {
  const left = minutesLeft >= 50 ? "una hora" : `${Math.max(5, Math.round(minutesLeft / 5) * 5)} minutos`;
  return {
    subject: `Falta${left === "una hora" ? "" : "n"} ${left}: ${r.title}`,
    html: template({
      heading: `Tu sorteo empieza en ${left}`,
      body: `<strong style="color:${INK}">${e(r.title)}</strong> se sortea en vivo${r.closesAt ? ` a las <strong style="color:${INK}">${new Intl.DateTimeFormat("es-PE", { timeZone: "America/Lima", hour: "numeric", minute: "2-digit", hour12: true }).format(r.closesAt)}</strong> (hora Perú)` : ""}. Ten la página a mano para verlo en directo.`,
      cta: { label: "Ver el sorteo", url: `${WEB_ORIGIN}/sorteos/${r.slug}` },
    }),
  };
}

export function startingSoonEmail(r: { title: string; slug: string; kind: string }): Mail {
  const bingo = r.kind === "BINGO", title = `<strong style="color:${INK}">${e(r.title)}</strong>`;
  return {
    subject: `Empieza en minutos: ${r.title}`,
    html: template({
      heading: `Tu ${bingo ? "bingo" : "sorteo"} empieza en unos minutos`,
      body: bingo ? `La sala de ${title} ya está abierta. Ven a tu asiento, saluda y deja la página abierta: las bolas salen solas, al mismo tiempo para todos.` : `Entra a ${title} y deja la página abierta: el show arranca solo, al mismo tiempo para todos.`,
      cta: { label: bingo ? "Entrar a la sala" : "Entrar ahora", url: `${WEB_ORIGIN}/${bingo ? "bingo" : "sorteos"}/${r.slug}` },
    }),
  };
}

/** Not a winner: how close they got, which anyone can check in the replay. */
export function resultsEmail(r: { title: string; slug: string; kind: string; winners: string[]; close: string }): Mail {
  const many = r.winners.length > 1;
  const names = r.winners.slice(0, 5).map((w) => `<strong style="color:${INK}">${e(w)}</strong>`).join(", ") + (r.winners.length > 5 ? ` y ${r.winners.length - 5} más` : "");
  return {
    subject: `Resultado de ${r.title}`,
    html: template({
      heading: "Esta vez no fue",
      body: `<strong style="color:${INK}">${e(r.title)}</strong> ya tiene ${many ? "ganadores" : "ganador"}: ${names}. ${r.close} Puedes ver la repetición y comprobar el resultado tú mismo.`,
      cta: { label: "Ver la repetición", url: r.kind === "BINGO" ? `${WEB_ORIGIN}/bingo/${r.slug}` : `${WEB_ORIGIN}/sorteos/${r.slug}/show` },
      footnote: "Gracias por participar.",
    }),
  };
}

/** You won: what, how much, and how to claim it safely. */
export function prizeClaimEmail(r: { title: string; slug: string; detail: string; valueCents: number; codes: string[] }): Mail {
  const plural = r.codes.length > 1;
  return {
    subject: `Ganaste: ${r.title}`,
    html: template({
      heading: "Ganaste. Reclama tu premio",
      preheader: `Tu premio de ${r.title} te está esperando.`,
      body: `${e(r.detail)} ganó <strong style="color:${INK}">${e(r.title)}</strong>${r.valueCents > 0 ? `, valorado en <strong style="color:${INK}">${usd(r.valueCents)}</strong>` : ""}. Felicidades.
        <p style="margin:14px 0 0">Para cobrarlo, escribe por <strong style="color:${INK}">Discord</strong> a <strong style="color:${INK}">@shoko_cc</strong> y entrégale ${plural ? "tus códigos" : "tu código"}:</p>
        ${box(r.codes.map((c) => `<div style="text-align:center;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:25px;font-weight:800;color:${GREEN};letter-spacing:.06em;padding:4px 0">${c}</div>`).join(""))}
        <div style="padding:12px 14px;border-radius:12px;background:#fff7ed;border:1px solid #fed7aa;color:#9a3412;font-size:14px"><strong>No compartas ${plural ? "estos códigos" : "este código"}.</strong> Solo dáselo a @shoko_cc. Quien lo tenga podría intentar cobrar por ti, y nadie de qori te lo pedirá por otro medio.</div>`,
      cta: { label: "Ver mi premio", url: `${WEB_ORIGIN}/cuenta?tab=premios` },
      footnote: "También lo encuentras siempre en tu cuenta, en Mis premios.",
    }),
  };
}

/** Cancelled, by falling short of its minimum or by us: refund + what's open. */
export function raffleCancelledEmail(r: { title: string; refunded: number; bonus: number; sold: number; min: number; kind: string; open: { title: string; slug: string; free: boolean }[] }): Mail {
  const unit = r.kind === "BINGO" ? "tarjetas" : "tickets", name = `<strong style="color:${INK}">${e(r.title)}</strong>`;
  const why = r.sold < r.min ? `${name} necesitaba ${r.min} ${unit} y llegó a ${r.sold}, así que no se pudo realizar.` : `Tuvimos que cancelar ${name}. Lamentamos el cambio de planes.`;
  const back = ` Los <strong style="color:${INK}">${r.refunded} lingotes</strong> que usaste ya están de vuelta en tu saldo.${r.bonus > 0 ? ` ${r.bonus === 1 ? "El que te regalamos" : `Los ${r.bonus} que te regalamos`} por esa compra ${r.bonus === 1 ? "se retiró" : "se retiraron"}.` : ""}`;
  const list = r.open.slice(0, 3).map((o) => `<li style="margin:7px 0"><a href="${WEB_ORIGIN}/sorteos/${o.slug}" style="color:${GREEN};font-weight:700;text-decoration:none">${e(o.title)}</a>${o.free ? " (gratis)" : ""}</li>`).join("");
  return {
    subject: r.refunded > 0 ? `${r.title} se canceló y te devolvimos tus lingotes` : `${r.title} se canceló`,
    html: template({
      heading: r.refunded > 0 ? "Te devolvimos tus lingotes" : "El sorteo se canceló",
      body: `${why}${r.refunded > 0 ? back : " Tu participación era gratis, así que no perdiste nada."}${list ? `<p style="margin:16px 0 0">Ahora mismo están abiertos:</p><ul style="padding-left:18px;margin:8px 0 0">${list}</ul>` : ""}`,
      cta: { label: "Ver sorteos", url: `${WEB_ORIGIN}/sorteos` },
    }),
  };
}

// ---- promotional (always sent through promoTo, which adds the opt-out)

export function raffleEventPromoEmail(r: {
  slug: string; title: string; kind: string; ticketPrice: number; totalTickets: number; minTickets: number;
  prizeValue: number; closesAt: Date | null; image: string | null; paidOnly: boolean;
}): Mail {
  const bingo = r.kind === "BINGO", free = r.ticketPrice === 0;
  const unit = bingo ? "tarjeta" : "ticket";
  const when = r.closesAt ? limaDate(r.closesAt) : null;
  const prize = r.prizeValue > 0 ? usd(r.prizeValue) : null;
  return {
    subject: `${free ? "Gratis: " : ""}${r.title}${prize && !r.title.includes(String(r.prizeValue / 100)) ? ` (${prize})` : ""}`,
    html: template({
      heading: e(r.title),
      preheader: `${prize ? `Premio de ${prize}. ` : ""}${when ? `En vivo el ${when}, hora Perú.` : ""}`,
      body:
        (r.image ? `<a href="${WEB_ORIGIN}/sorteos/${r.slug}"><img src="${r.image}" width="460" alt="" style="width:100%;max-width:460px;border-radius:14px;display:block;margin:0 0 18px;border:0"></a>` : "") +
        `${prize ? `Premio valorado en <strong style="color:${INK}">${prize}</strong>. ` : ""}${when ? `Se sortea en vivo el <strong style="color:${INK}">${when}</strong> (hora Perú). ` : ""}` +
        `${free ? `Participar es <strong style="color:${INK}">gratis</strong>` : `Cada ${unit} cuesta <strong style="color:${INK}">${r.ticketPrice} lingotes</strong> (${usd(r.ticketPrice * 10)})`} y hay ${r.totalTickets} ${unit}s.` +
        (bingo ? ` Es un bingo en vivo: elige tus números y gana quien llene primero su tarjeta.` : ` El show elimina tickets hasta que queda el ganador.`) +
        (r.paidOnly ? `<p style="margin:14px 0 0"><strong style="color:${INK}">Exclusivo para Suertudos:</strong> participan quienes han recargado al menos una vez, desde USD 1.</p>` : ""),
      cta: { label: free ? "Participar gratis" : `Comprar mi ${unit}`, url: `${WEB_ORIGIN}/sorteos/${r.slug}` },
      footnote: "El resultado se puede comprobar: publicamos todos los datos al terminar.",
    }),
  };
}

/** Free-form announcement written by the admin. */
export function announcementEmail(a: { subject: string; heading: string; text: string; ctaLabel?: string; ctaUrl?: string; imageUrl?: string }): Mail {
  const paragraphs = a.text.split(/\n{2,}/).map((p) => `<p style="margin:0 0 14px">${e(p).replace(/\n/g, "<br>")}</p>`).join("");
  return {
    subject: a.subject,
    html: template({
      heading: e(a.heading),
      body: (a.imageUrl ? `<img src="${e(a.imageUrl)}" width="460" alt="" style="width:100%;max-width:460px;border-radius:14px;display:block;margin:0 0 18px;border:0">` : "") + paragraphs,
      cta: a.ctaLabel && a.ctaUrl ? { label: e(a.ctaLabel), url: e(a.ctaUrl) } : undefined,
    }),
  };
}

/** Owner review of a manual top-up: screenshot + amounts + link to decide. */
export function yapeReviewEmail(o: { nickname: string | null; email: string | null; amountUsd: number; amountPen: number; proofUrl: string; reviewUrl: string; adminUrl: string }): Mail {
  const pen = (o.amountPen / 100).toFixed(2);
  const row = (k: string, v: string) => `<tr><td style="padding:4px 0;color:#8a9994;font-size:13px">${k}</td><td style="padding:4px 0;text-align:right;font-weight:700;color:${INK};font-size:14px">${v}</td></tr>`;
  return {
    subject: `Recarga por validar: S/ ${pen} de ${o.nickname ?? "un usuario"}`,
    html: template({
      heading: "Recarga por validar",
      body: `Revisa la captura, comprueba que <strong style="color:${INK}">el monto coincide</strong> y que el dinero llegó a tu cuenta.
        ${box(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${row("Usuario", e(o.nickname ?? "sin nombre"))}${row("Correo", e(o.email ?? "-"))}${row("Debía pagar", `S/ ${pen}`)}${row("Equivale a", usd(o.amountUsd))}</table>`)}
        <a href="${o.proofUrl}"><img src="${o.proofUrl}" alt="Captura del pago" style="width:100%;max-width:460px;border-radius:12px;border:1px solid #e1e9e5;display:block"></a>`,
      cta: { label: "Revisar y decidir", url: o.reviewUrl },
      footnote: `También puedes hacerlo desde el <a href="${o.adminUrl}" style="color:${GREEN}">panel de administración</a>.`,
    }),
  };
}

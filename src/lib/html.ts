/** Escape text for HTML (element content and double-quoted attributes). */
export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

const WEB_ORIGIN = process.env.WEB_ORIGIN ?? "https://qori.cc";

/** Minimal branded page for links opened from an email. `body` is trusted HTML. */
export function simplePage(title: string, body: string, tone: "ok" | "bad" | "neutral" = "neutral"): string {
  const color = tone === "ok" ? "#047857" : tone === "bad" ? "#b91c1c" : "#0b1f1a";
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${escapeHtml(title)} · qori</title></head>
<body style="margin:0;background:#f4f7f5;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#5b6b66">
<div style="max-width:440px;margin:64px auto;background:#fff;border:1px solid #e1e9e5;border-radius:20px;padding:32px;text-align:center">
<img src="${WEB_ORIGIN}/logo.png" width="36" height="36" alt="">
<h1 style="font-size:22px;color:${color};margin:14px 0 8px">${escapeHtml(title)}</h1>
<div style="font-size:15px;line-height:1.6">${body}</div>
</div></body></html>`;
}

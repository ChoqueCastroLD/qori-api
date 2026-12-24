import { beforeEach, describe, expect, test } from "bun:test";
import { app, call, db, get, HAS_DB, mailbox, makeRaffle, makeUser, post, resetDb } from "./helpers";
import { safeNext } from "../src/lib/redirect";
import { cleanRef } from "../src/lib/referrals";

test("only paths on our own site are accepted as a return address", () => {
  for (const ok of ["/", "/sorteos/ps5", "/sorteos/ps5?reanudar=1", "/cuenta?tab=premios", "/u/juan_1"]) expect(safeNext(ok)).toBe(ok);
  for (const bad of ["//evil.com", "/\\evil.com", "https://evil.com", "javascript:alert(1)", "/%2f%2fevil.com", "/%5cevil.com", "/api/auth/logout", "/a\nb", "", null, undefined, 7, "/" + "a".repeat(400)]) expect(safeNext(bad)).toBe(null);
});
test("referral codes are normalized", () => {
  expect(cleanRef(" TotoroScan ")).toBe("totoroscan");
  expect(cleanRef("D8M7L4DW")).toBe("d8m7l4dw");
  for (const bad of ["a", "<script>", "../x", "", null, "x".repeat(50)]) expect(cleanRef(bad)).toBe(null);
});

describe.skipIf(!HAS_DB)("access", () => {
  beforeEach(resetDb);
  const signUp = async (email: string, extra = {}, headers = {}) => {
    await post("/auth/request-code", { email });
    const code = mailbox.findLast((m) => m.to === email)!.subject.match(/^\d{6}/)![0];
    return post("/auth/register", { email, code, password: "una-clave-larga", name: "Ana", ...extra }, { headers });
  };
  const sessionOf = (r: { cookies: string[] }) => ({ cookie: r.cookies.find((c) => c.startsWith("qori_session="))!.split(";")[0] });

  test("every admin route refuses anonymous visitors and normal users", async () => {
    const user = await makeUser();
    const routes = app.routes.filter((r) => r.path.startsWith("/api/admin"));
    expect(routes.length).toBeGreaterThan(35);
    for (const r of routes) {
      const path = r.path.replace("/api", "").replace(/:\w+/g, "x");
      const opts = r.method === "GET" ? {} : { body: {} };
      expect([r.method, path, (await call(r.method, path, opts)).status]).toEqual([r.method, path, 401]);
      expect([r.method, path, (await call(r.method, path, { ...opts, as: user })).status]).toEqual([r.method, path, 401]);
    }
    expect((await get("/admin/raffles", { headers: { authorization: "Bearer test-admin-token-0123456789" } })).status).toBe(200);
    expect((await get("/admin/raffles", { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
  }, 60_000);

  test("sign up with the emailed code, sign in, sign out", async () => {
    const r = await signUp("ana@gmail.com");
    expect(r.body.user).toMatchObject({ email: "ana@gmail.com", emailVerified: true, hasPassword: true });
    expect(r.cookies[0]).toContain("HttpOnly");
    expect(r.cookies[0]).toContain("SameSite=Lax");
    expect((await post("/auth/request-code", { email: "ana@gmail.com" })).body.error).toBe("email_taken");
    const login = await post("/auth/login", { email: "ANA@gmail.com ".trim(), password: "una-clave-larga" });
    const as = sessionOf(login);
    expect((await get("/auth/me", { as })).body.user.email).toBe("ana@gmail.com");
    await post("/auth/logout", {}, { as });
    expect((await get("/auth/me", { as })).body.user).toBe(null);
    expect((await get("/auth/me", { as: { cookie: "qori_session=junk" } })).body.user).toBe(null);
  });

  test("the code can't be guessed: five tries, even in parallel", async () => {
    await post("/auth/request-code", { email: "eva@gmail.com" });
    const real = mailbox.at(-1)!.subject.match(/^\d{6}/)![0], wrong = real === "000000" ? "111111" : "000000";
    const res = await Promise.all(Array.from({ length: 12 }, () => post("/auth/register", { email: "eva@gmail.com", code: wrong, password: "una-clave-larga" })));
    expect(res.filter((r) => r.body.error === "invalid_code").length).toBe(5);
    expect((await post("/auth/register", { email: "eva@gmail.com", code: real, password: "una-clave-larga" })).status).toBe(429);
  });

  test("password login: clear errors and brute force protection that can't lock the owner out", async () => {
    await makeUser({ email: "g@gmail.com" }); // created with Google
    expect((await post("/auth/login", { email: "g@gmail.com", password: "x" })).body.error).toBe("use_google");
    await makeUser({ email: "p@gmail.com", password: "correcta123" });
    const from = (ip: string, password: string) => post("/auth/login", { email: "p@gmail.com", password }, { headers: { "x-real-ip": ip } });
    for (let i = 0; i < 8; i++) expect((await from("6.6.6.6", "mala")).body.error).toBe("invalid_credentials");
    expect((await from("6.6.6.6", "correcta123")).status).toBe(429); // the attacker
    expect((await from("190.1.1.1", "correcta123")).status).toBe(200); // the owner, from home
  }, 30_000);

  test("reset link: works once, closes every session, warns by email", async () => {
    const u = await makeUser({ email: "r@gmail.com", password: "vieja-clave" });
    await post("/auth/forgot-password", { email: "r@gmail.com" });
    await Bun.sleep(100);
    const token = decodeURIComponent(mailbox.at(-1)!.html.match(/token=([^"]+)"/)![1]);
    expect((await post("/auth/reset-password", { token, password: "nueva-clave-1" })).body.ok).toBe(true);
    expect((await post("/auth/reset-password", { token, password: "otra-clave-22" })).body.error).toBe("invalid_token");
    expect((await get("/auth/me", { as: u })).body.user).toBe(null);
    expect((await post("/auth/login", { email: "r@gmail.com", password: "nueva-clave-1" })).status).toBe(200);
    await Bun.sleep(50);
    expect(mailbox.some((m) => m.subject.includes("Cambiaste tu contraseña"))).toBe(true);
    // Same answer for an address that doesn't exist.
    expect((await post("/auth/forgot-password", { email: "nadie@gmail.com" })).body).toEqual({ ok: true });
  });

  test("change password keeps this session and closes the others; Google accounts can set one", async () => {
    const u = await makeUser({ email: "c@gmail.com", password: "vieja-clave" });
    const other = sessionOf(await post("/auth/login", { email: "c@gmail.com", password: "vieja-clave" }));
    expect((await post("/auth/change-password", { current: "no", password: "nueva-clave-1" }, { as: u })).body.error).toBe("wrong_password");
    expect((await post("/auth/change-password", { current: "vieja-clave", password: "nueva-clave-1" }, { as: u })).body.ok).toBe(true);
    expect((await get("/auth/me", { as: u })).body.user).not.toBe(null);
    expect((await get("/auth/me", { as: other })).body.user).toBe(null);
    const g = await makeUser({ email: "h@gmail.com" });
    expect((await post("/auth/change-password", { password: "nueva-clave-1" }, { as: g })).body.ok).toBe(true);
  });

  test("Google: the invite survives in the cookie even when the link lost it", async () => {
    const start = await get("/auth/google?next=/sorteos/ps5", { headers: { cookie: "qori_ref=TOTOROSCAN" } });
    expect(start.status).toBe(302);
    expect(start.headers.get("location")).toStartWith("https://accounts.google.com/");
    const jar = start.cookies.join("\n");
    expect(jar).toContain("qori_oauth_ref=totoroscan");
    expect(decodeURIComponent(jar)).toContain("qori_oauth_next=/sorteos/ps5");
    expect((await get("/auth/google?next=//evil.com")).cookies.some((c) => c.startsWith("qori_oauth_next=") && c.includes("evil"))).toBe(false);
    expect((await get("/auth/google/callback?code=a&state=b")).headers.get("location")).toContain("/entrar?oauth=failed");
    expect((await get("/auth/google/callback?error=access_denied")).headers.get("location")).toContain("oauth=cancelled");
  });

  test("sign-ups are credited to whoever invited them", async () => {
    const boss = await makeUser();
    await db.affiliate.create({ data: { code: "totoroscan", name: "Totoro" } });
    await signUp("b1@gmail.com", { ref: boss.referralCode });
    await signUp("b2@gmail.com", {}, { cookie: "qori_ref=TOTOROSCAN", "cf-ipcountry": "MX", "x-real-ip": "162.158.0.9", "cf-connecting-ip": "189.1.2.3" });
    const [a, b] = [await db.user.findUniqueOrThrow({ where: { email: "b1@gmail.com" } }), await db.user.findUniqueOrThrow({ where: { email: "b2@gmail.com" }, include: { affiliate: true } })];
    expect(a.referredById).toBe(boss.id);
    expect([b.affiliate?.code, b.country, b.signupIp]).toEqual(["totoroscan", "MX", "189.1.2.3"]);
  });

  test("profile: rules for names and pictures", async () => {
    const u = await makeUser(), patch = (body: any) => call("PATCH", "/me/profile", { as: u, body });
    expect((await patch({ avatarUrl: "https://tracker.evil/x.png" })).body.error).toBe("avatar_invalid");
    expect((await patch({ avatarUrl: "https://lh3.googleusercontent.com/a/x" })).status).toBe(200);
    expect((await patch({ nickname: "SuckMyDick" })).body.error).toBe("nickname_offensive");
    expect((await patch({ username: "admin" })).body.error).toBe("username_reserved");
    expect((await patch({ username: "juan_99", nickname: "Juan" })).body.user).toMatchObject({ username: "juan_99", nickname: "Juan" });
    expect((await patch({ username: "juan_100" })).body.error).toBe("username_cooldown");
    expect(JSON.stringify((await get("/u/juan_99")).body)).not.toContain("@gmail.com");
  });

  test("uploads must be real images, whatever the browser says", async () => {
    const { sniffImage } = await import("../src/lib/storage");
    expect(sniffImage(new TextEncoder().encode("<html><script>alert(1)</script>"))).toBe(null);
    expect(sniffImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]))).toBe("image/png");
    expect(sniffImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
  });

  test("chat: limits, links, moderation", async () => {
    const r = await makeRaffle(), u = await makeUser(), admin = await makeUser({ role: "ADMIN" });
    const say = (text: string, as = u) => post(`/raffles/${r.slug}/chat`, { text }, { as });
    expect((await post(`/raffles/${r.slug}/chat`, { text: "hola" })).status).toBe(401);
    const ok = await say("  hola a todos ");
    expect(ok.body.message.text).toBe("hola a todos");
    expect((await say("rápido")).body.error).toBe("too_fast");
    await Bun.sleep(1600);
    expect((await say("reclama en premio-gratis.xyz")).body.error).toBe("no_links");
    expect((await get(`/raffles/${r.slug}/chat?after=garbage`)).body.messages.length).toBe(1);
    expect((await call("DELETE", `/admin/chat/${ok.body.message.id}`, { as: admin })).body.ok).toBe(true);
    expect((await get(`/raffles/${r.slug}/chat`)).body.messages.length).toBe(0);
    await db.user.update({ where: { id: u.id }, data: { canChat: false } });
    expect((await say("hola")).body.error).toBe("chat_disabled");
  });

  test("promos respect the opt-out, which a link scanner can't trigger", async () => {
    const admin = await makeUser({ role: "ADMIN", emailAlerts: false }), a = await makeUser(), b = await makeUser({ emailAlerts: false });
    const r = await makeRaffle({ title: "<b>PS5</b>" });
    expect((await post(`/admin/raffles/${r.id}/promo-email`, {}, { as: admin })).body).toMatchObject({ dryRun: true, count: 1 });
    expect(mailbox.length).toBe(0);
    await post(`/admin/raffles/${r.id}/promo-email?confirm=SEND`, {}, { as: admin });
    expect(mailbox.map((m) => m.to)).toEqual([a.email]);
    expect(mailbox[0].html).toContain("&lt;b&gt;PS5&lt;/b&gt;");
    expect(mailbox[0].headers?.["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
    const link = new URL(mailbox[0].headers!["List-Unsubscribe"].slice(1, -1));
    const path = link.pathname.replace("/api", "") + link.search;
    await get(path);
    expect((await db.user.findUniqueOrThrow({ where: { id: a.id } })).emailAlerts).toBe(true);
    await call("POST", path, { headers: { "content-type": "application/x-www-form-urlencoded" } });
    expect((await db.user.findUniqueOrThrow({ where: { id: a.id } })).emailAlerts).toBe(false);
    expect(b.emailAlerts).toBe(false);
  });

  test("admin edits: rules lock once people are in, changes are public, photos are always fixable", async () => {
    const admin = await makeUser({ role: "ADMIN" }), u = await makeUser({ lingotes: 50 });
    const r = await makeRaffle({ ticketPrice: 5, minTickets: 10 });
    await post(`/raffles/${r.slug}/buy`, { quantity: 1 }, { as: u });
    const patch = (body: any) => call("PATCH", `/admin/raffles/${r.id}`, { as: admin, body });
    expect((await patch({ ticketPrice: 1 })).body.error).toBe("price_locked");
    expect((await patch({ closesAt: new Date(Date.now() - 86_400_000).toISOString() })).body.error).toBe("date_in_past");
    expect((await patch({ status: "DRAWN" })).status).toBe(422);
    expect((await patch({ minTickets: 5 })).status).toBe(200);
    expect((await get(`/raffles/${r.slug}`)).body.changeLog[0]).toMatchObject({ field: "minTickets", from: 10, to: 5 });
    await db.raffle.update({ where: { id: r.id }, data: { status: "DRAWN", drawnAt: new Date() } });
    expect((await patch({ prizeValue: 1 })).body.error).toBe("locked");
    expect((await patch({ images: ["https://r2.qori.cc/raffles/a.png"] })).status).toBe(200);
    expect((await call("DELETE", `/admin/raffles/${r.id}`, { as: admin })).body.error).toBe("has_paid_orders");
  });

  test("drafts are invisible to everyone but admins; the seed is never shown early", async () => {
    const admin = await makeUser({ role: "ADMIN" });
    const d = await makeRaffle({ status: "DRAFT" }), o = await makeRaffle();
    expect((await get(`/raffles/${d.slug}`)).status).toBe(404);
    expect((await get(`/raffles/${d.slug}/participants`)).status).toBe(404);
    expect((await get(`/raffles/${d.slug}`, { as: admin })).status).toBe(200);
    expect(JSON.stringify((await get("/admin/raffles", { as: admin })).body)).not.toContain(o.serverSeed!);
    expect(JSON.stringify((await get("/raffles")).body)).not.toContain(o.serverSeed!);
  });

  test("errors are plain JSON and never leak internals", async () => {
    expect((await get("/nope")).body).toEqual({ error: "not_found" });
    expect((await post("/auth/login", { email: "x" })).body).toEqual({ error: "invalid_request" });
    expect((await get("/health")).body).toMatchObject({ ok: true });
    expect((await get("/health")).headers.get("x-content-type-options")).toBe("nosniff");
  });
});

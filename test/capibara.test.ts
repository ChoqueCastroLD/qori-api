import { beforeEach, describe, expect, test } from "bun:test";
import { call, capibara, db, get, HAS_DB, makeRaffle, makeUser, mailbox, post, resetDb, type Reply } from "./helpers";
import { lookOf, looksOf } from "../src/lib/looks";
import { forgetChat } from "../src/routes/chat";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ULTRA = { nivel: "ultra", meses: 14, marco: null, estilo: { letra: "gotica", efecto: "oro", marco: "dragon", placa: "castillo", acento: "#FF8800", tema: "dorado" }, foto: null };
const person = (id: number, over: object = {}) => ({ id, username: `Lectora ${id}`, slug: `lectora-${id}`, email: `lectora${id}@gmail.com`, emailVerified: true, imageUrl: "https://r2.capibaratraductor.com/profile_pictures/avatar-512x512-1_ab.webp", bannerUrl: null, ...over });
const jar = (r: Reply) => r.cookies.filter((c) => !/=;/.test(c)).map((c) => c.split(";")[0]).join("; ");
const session = (r: Reply) => ({ cookie: r.cookies.find((c) => c.startsWith("qori_session="))?.split(";")[0] ?? "" });

/** The whole trip: off to Capibara, "yes", and back with the code. */
async function through(user: object, o: { as?: { cookie: string }; query?: string; cookie?: string } = {}): Promise<Reply> {
  const out = await get(`/auth/capibara${o.query ?? ""}`, { headers: { cookie: [o.as?.cookie, o.cookie].filter(Boolean).join("; ") } });
  const redirect = new URL(out.headers.get("location")!).searchParams.get("redirect")!, code = `code-${Math.random()}`;
  capibara.codes.set(code, { redirect, user });
  const back = new URL(redirect);
  return get(`/auth/capibara/callback${back.search}&code=${code}`, { headers: { cookie: [jar(out), o.as?.cookie].filter(Boolean).join("; ") } });
}
const goes = (r: Reply) => r.headers.get("location")!.replace("https://qori.test", "");

describe("what a look may carry", () => {
  test("the plan, the names of what they chose and nothing else", () => {
    expect(lookOf(ULTRA)).toEqual({ plan: "ultra", months: 14, font: "gotica", effect: "oro", frame: "dragon", scene: "castillo", accent: "#ff8800", theme: "dorado" });
    expect(lookOf({ nivel: null, meses: 0, marco: "navidad-2026" })).toEqual({ plan: null, months: 0, season: "navidad-2026" });
    for (const nothing of [null, undefined, "x", {}, { nivel: "dios", meses: 3 }, { nivel: null, meses: 9, marco: null }]) expect(lookOf(nothing)).toBeNull();
  });
  test("nothing that could end up as code or as somebody else's address", () => {
    const evil = lookOf({ nivel: "pro", meses: "muchos", marco: "../x", estilo: { letra: "a;}body{", efecto: 'x" onload="', marco: "https://evil/x", placa: ["a"], acento: "red;background:url(//evil)", tema: "__proto__" }, foto: "https://evil.test/r2.capibaratraductor.com/x.webp" });
    expect(evil).toEqual({ plan: "pro", months: 0 });
    expect(lookOf({ ...ULTRA, foto: "https://r2.capibaratraductor.com/profile_pictures/a-anim.webp" })?.photo).toBe("https://r2.capibaratraductor.com/profile_pictures/a-anim.webp");
    expect(lookOf({ ...ULTRA, foto: "https://r2.capibaratraductor.com/../secreto.webp" })?.photo).toBeUndefined();
  });
});

describe.skipIf(!HAS_DB)("coming in with Capibara Traductor", () => {
  beforeEach(resetDb);

  test("the first time it opens an account, credited to whoever invited them and with their picture", async () => {
    capibara.looks[7] = ULTRA;
    const boss = await makeUser(), r = await through(person(7), { query: `?next=/sorteos/ps5&ref=${boss.referralCode}` });
    expect([r.status, goes(r)]).toEqual([302, "/sorteos/ps5"]);
    const u = await db.user.findUniqueOrThrow({ where: { email: "lectora7@gmail.com" }, include: { oauthAccounts: true } });
    expect(u).toMatchObject({ nickname: "Lectora 7", referredById: boss.id, passwordHash: null, avatarUrl: "https://r2.capibaratraductor.com/profile_pictures/avatar-512x512-1_ab.webp" });
    expect(u.emailVerified).not.toBeNull();
    expect(u.oauthAccounts).toMatchObject([{ provider: "capibara", providerAccountId: "7", handle: "lectora-7" }]);
    // In already, and with her style from the first page.
    expect((await get("/auth/me", { as: session(r) })).body.user).toMatchObject({ nickname: "Lectora 7", look: { plan: "ultra", frame: "dragon" } });
    // The second time it's the same account, and nowhere in particular is the home.
    expect(goes(await through(person(7, { username: "Otro nombre" })))).toBe("/");
    expect(await db.user.count()).toBe(2);
    expect(goes(await through(person(8)))).toBe("/sorteos?bienvenida=1");
  });

  test("with an address already used here it's the same person, if Capibara has proved it", async () => {
    const ana = await makeUser({ email: "lectora7@gmail.com", password: "clave-larga-1" });
    await through(person(7));
    expect(await db.oAuthAccount.findFirstOrThrow({ where: { providerAccountId: "7" } })).toMatchObject({ userId: ana.id });
    expect((await db.user.findUniqueOrThrow({ where: { id: ana.id } })).passwordHash).not.toBeNull();
  });

  test("two taps on yes are one account, and an address of a company that is already here comes in", async () => {
    const both = await Promise.all([through(person(7)), through(person(7)), through(person(7))]);
    expect(both.every((r) => session(r).cookie.length > 20)).toBe(true);
    expect([await db.user.count(), await db.oAuthAccount.count()]).toEqual([1, 1]);
    const boss = await makeUser({ email: "ana@empresa.pe" }); // through Google
    await through(person(8, { email: "ana@empresa.pe" }));
    expect(await db.oAuthAccount.findFirstOrThrow({ where: { providerAccountId: "8" } })).toMatchObject({ userId: boss.id });
  });

  test("an address nobody has proved opens nothing", async () => {
    await makeUser({ email: "lectora7@gmail.com" });
    for (const emailVerified of [false, undefined, "true"]) expect(goes(await through(person(7, { emailVerified })))).toBe("/entrar?oauth=capibara_unverified");
    expect(goes(await through(person(9, { email: "x@correo-de-usar-y-tirar.test" })))).toBe("/entrar?oauth=capibara_email");
    expect([await db.user.count(), await db.oAuthAccount.count()]).toEqual([1, 0]);
  });

  test("the door is only shown when it leads somewhere", async () => {
    const key = process.env.CAPIBARA_SSO_SECRET;
    expect((await get("/auth/doors")).body).toEqual({ google: true, capibara: true });
    try {
      process.env.CAPIBARA_SSO_SECRET = "";
      expect((await get("/auth/doors")).body.capibara).toBe(false);
      expect(goes(await get("/auth/capibara"))).toBe("/entrar?oauth=capibara_unavailable");
      expect((await get("/me/capibara", { as: await makeUser() })).body).toEqual({ on: false, linked: null });
    } finally { process.env.CAPIBARA_SSO_SECRET = key; }
  });

  test("only whoever left from here can come back, once", async () => {
    const out = await get("/auth/capibara"), redirect = new URL(out.headers.get("location")!).searchParams.get("redirect")!, q = new URL(redirect).search;
    expect(out.headers.get("location")).toContain("/sso/authorize?redirect=https%3A%2F%2Fqori.test%2Fapi%2Fauth%2Fcapibara%2Fcallback%3Fstate%3D");
    capibara.codes.set("c1", { redirect, user: person(7) });
    expect(goes(await get(`/auth/capibara/callback${q}&code=c1`))).toBe("/entrar?oauth=capibara_failed"); // somebody else's browser
    expect(goes(await get("/auth/capibara/callback?state=otro&code=c1", { headers: { cookie: jar(out) } }))).toBe("/entrar?oauth=capibara_failed");
    expect(capibara.asked).toHaveLength(0); // it never got to spend the code
    expect(goes(await get(`/auth/capibara/callback${q}&code=c1`, { headers: { cookie: jar(out) } }))).toBe("/sorteos?bienvenida=1");
    expect(goes(await get(`/auth/capibara/callback${q}&code=c1`, { headers: { cookie: jar(out) } }))).toBe("/entrar?oauth=capibara_failed");
    capibara.down = true;
    expect(goes(await through(person(8)))).toBe("/entrar?oauth=capibara_failed");
  });

  test("signed in, the same trip links both accounts: one each", async () => {
    capibara.looks[7] = ULTRA;
    const ana = await makeUser({ password: "clave-larga-1" }), luis = await makeUser();
    expect((await get("/me/capibara", { as: ana })).body).toEqual({ on: true, linked: null });
    expect(goes(await through(person(7, { emailVerified: false }), { as: ana }))).toBe("/cuenta?tab=ajustes&capibara=ok"); // linking doesn't need the email
    expect((await get("/me/capibara", { as: ana })).body).toMatchObject({ linked: { handle: "lectora-7", look: { frame: "dragon" } } });
    expect((await db.user.findUniqueOrThrow({ where: { id: ana.id } }))).toMatchObject({ email: ana.email, nickname: ana.nickname });
    expect(goes(await through(person(7), { as: luis }))).toBe("/cuenta?tab=ajustes&capibara=taken");
    // Another Capibara account takes the place of the first.
    await through(person(8), { as: ana });
    expect((await db.oAuthAccount.findMany({ where: { userId: ana.id } })).map((x) => x.providerAccountId)).toEqual(["8"]);
    expect((await call("DELETE", "/me/capibara", { as: ana })).body).toEqual({ ok: true });
    expect((await get("/me/capibara", { as: ana })).body.linked).toBeNull();
  });

  test("nobody is left without a door", async () => {
    const r = await through(person(7)), as = session(r);
    expect((await call("DELETE", "/me/capibara", { as })).body.error).toBe("last_door");
    expect((await post("/auth/login", { email: "lectora7@gmail.com", password: "x" })).body.error).toBe("use_capibara");
    await post("/auth/change-password", { password: "nueva-clave-1" }, { as });
    expect((await call("DELETE", "/me/capibara", { as })).status).toBe(200);
  });

  test("an account left as a trap opens for its real owner only", async () => {
    // Somebody set it up with an address that isn't theirs, and linked their own Capibara to it.
    const trap = await makeUser({ email: "victima@gmail.com", emailVerified: null, password: "la-del-tramposo" });
    await through(person(66), { as: trap });
    await post("/auth/forgot-password", { email: "victima@gmail.com" });
    for (let i = 0; i < 100 && !mailbox.length; i++) await sleep(20); // it's sent behind the answer
    const token = decodeURIComponent(mailbox.at(-1)!.html.match(/token=([^"&]+)/)![1]);
    expect((await post("/auth/reset-password", { token, password: "la-de-la-victima" })).status).toBe(200);
    expect(goes(await through(person(66, { emailVerified: false })))).toBe("/entrar?oauth=capibara_unverified");
    expect((await get("/auth/me", { as: trap })).body.user).toBeNull();
    expect((await post("/auth/login", { email: "victima@gmail.com", password: "la-de-la-victima" })).status).toBe(200);
  });

  test("their style goes wherever they are seen, and never their Capibara account", async () => {
    capibara.looks[7] = ULTRA;
    const ana = session(await through(person(7))), luis = await makeUser(), r = await makeRaffle({ ticketPrice: 0 });
    await post(`/raffles/${r.slug}/buy`, { quantity: 1 }, { as: ana }); await post(`/raffles/${r.slug}/buy`, { quantity: 1 }, { as: luis });
    const { body: said } = await post(`/raffles/${r.slug}/chat`, { text: "hola" }, { as: ana }), { body: list } = await get(`/raffles/${r.slug}/participants`), { body: chat } = await get(`/raffles/${r.slug}/chat`);
    expect(said.message.look).toMatchObject({ plan: "ultra", effect: "oro" });
    expect(chat.messages[0].look).toEqual(said.message.look);
    expect(list.participants.find((p: any) => p.nickname === "Lectora 7").look).toMatchObject({ frame: "dragon" });
    expect(list.participants.find((p: any) => p.nickname === luis.nickname)).not.toHaveProperty("look");
    await call("PATCH", "/me/profile", { as: ana, body: { username: "lectora" } });
    const profile = await get("/u/lectora");
    expect(profile.body.profile.look.font).toBe("gotica");
    expect(JSON.stringify([list, chat, profile.body])).not.toContain("lectora-7");
  });

  test("stickers: everybody has some, a plan brings more, and only your own can be sent", async () => {
    capibara.looks[7] = ULTRA;
    const ana = session(await through(person(7))), luis = await makeUser(), r = await makeRaffle(), send = (as: { cookie: string }, body: object) => post(`/raffles/${r.slug}/chat`, body, { as });
    const hers = (await get("/me/stickers", { as: ana })).body, his = (await get("/me/stickers", { as: luis })).body;
    expect([hers.on, hers.linked, his.linked]).toEqual([true, true, false]);
    expect(hers.groups.map((g: any) => [g.id, g.stickers.map((s: any) => [s.id, s.mine])])).toEqual([["siempre", [["capi-v1/reir", true]]], ["plan", [["capi-v1/fiesta", true]]], ["leer", [["capi-logros-1/maraton", false]]]]); // no scan's, nothing from elsewhere
    expect(his.groups[1].stickers[0].mine).toBe(false);
    expect(hers.groups[2].stickers[0]).toMatchObject({ what: "Lee 100 capítulos", done: 12, goal: 100 });
    expect((await send(ana, { sticker: "capi-v1/fiesta" })).body.message).toMatchObject({ sticker: "capi-v1/fiesta", text: "Sticker fiesta" });
    expect((await send(luis, { sticker: "capi-v1/reir" })).status).toBe(200);
    expect((await get(`/raffles/${r.slug}/chat`)).body.messages.map((m: any) => m.sticker)).toEqual(["capi-v1/fiesta", "capi-v1/reir"]);
    // Switched off later on: what was sent stays, in words.
    const key = process.env.CAPIBARA_SSO_SECRET;
    try { process.env.CAPIBARA_SSO_SECRET = ""; forgetChat(); expect((await get(`/raffles/${r.slug}/chat`)).body.messages.map((m: any) => [m.text, m.sticker])).toEqual([["Sticker fiesta", undefined], ["Sticker reir", undefined]]); } finally { process.env.CAPIBARA_SSO_SECRET = key; forgetChat(); }
    const eva = await makeUser();
    for (const sticker of ["capi-v1/fiesta", "scan-4/x", "../x", "capi-logros-1/maraton"]) expect((await send(eva, { sticker })).body.error).toBe("not_your_sticker");
    expect((await send(eva, {})).body.error).toBe("empty");
    expect((await send(eva, { text: "hola" })).body.message.sticker).toBeNull();
  });

  test("a new style arrives by itself, and Capibara being down changes nothing", async () => {
    capibara.looks[7] = ULTRA;
    await through(person(7));
    const { id } = await db.user.findUniqueOrThrow({ where: { email: "lectora7@gmail.com" } }), look = async () => (await looksOf([id, null, id])).get(id), old = () => db.oAuthAccount.updateMany({ data: { lookAt: new Date(Date.now() - 3600_000) } });
    const asked = () => capibara.asked.filter((x) => x.path === "cuentas").length, first = asked();
    capibara.looks[7] = { ...ULTRA, estilo: { marco: "fenix" } };
    expect(await look()).toMatchObject({ frame: "dragon" });
    expect(asked()).toBe(first); // it's recent: nobody asks
    await old();
    await Promise.all([look(), look(), look()]); // a crowd asks once, and nobody waits
    await sleep(120);
    expect(asked()).toBe(first + 1);
    expect(await look()).toEqual({ plan: "ultra", months: 14, frame: "fenix" });
    delete capibara.looks[7]; // the plan ended
    await old(); await look(); await sleep(120);
    expect(await look()).toBeUndefined();
    capibara.looks[7] = ULTRA; await old(); await look(); await sleep(120);
    capibara.down = true; await old();
    expect(await look()).toMatchObject({ frame: "dragon" });
    await sleep(120);
    const tries = asked();
    await look(); await sleep(60);
    expect(asked()).toBe(tries); // it's down: leave it alone for a while
    expect(await look()).toMatchObject({ frame: "dragon" });
  });
});

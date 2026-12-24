// Things that went wrong once, or were about to: timing, abuse and bad luck.
import { beforeEach, describe, expect, test } from "bun:test";
import { call, db, get, HAS_DB, ledgerIsSound, mailbox, makeRaffle, makeUser, paypalOrders, post, resetDb, roundHasPassed } from "./helpers";
import { provider } from "./setup";
import { executeDraw, freezeRaffle, recoverStuckDraws, refundRaffle } from "../src/lib/draw";
import { expireAbandonedTopups, reconcileTopups } from "../src/lib/reconcile";
import { sendBatch } from "../src/lib/email";
import { makeScopedToken } from "../src/lib/emailToken";
import { notifyTick } from "../src/scheduler";
import { generateShowFor } from "../src/show";
import { showDurationMs, stageMs } from "../src/lib/showTiming";
import { testbotEmail } from "../src/lib/testbots";

const DAY = 86_400_000;
const balanceOf = async (id: string) => (await db.user.findUniqueOrThrow({ where: { id } })).balance;

test("a small show drawn with an older algorithm lasts what the player takes to tell it", () => {
  // Without the detail of each shot, the player spins the revolver once per elimination.
  const show = generateShowFor(2, { digest: "ab".repeat(32), ticketCount: 12, winnersCount: 1, games: ["ROCKETS", "BOMBS", "ROULETTE"], finale: "ROULETTE" });
  const finale = show.stages.at(-1)!;
  expect(finale.data?.shots).toBeUndefined();
  expect(stageMs(finale)).toBeGreaterThan(finale.eliminated.length * 5000);
  expect(showDurationMs(show)).toBeGreaterThan(stageMs(finale));
});

describe.skipIf(!HAS_DB)("edges", () => {
  beforeEach(async () => { await resetDb(); provider.emailFails = 0; provider.seenKeys.length = 0; });

  test("nobody can pass for a rehearsal player and close a bingo to everyone else", async () => {
    const b = await makeRaffle({ kind: "BINGO", ticketPrice: 1 }), admin = await makeUser({ role: "ADMIN" });
    const troll = await makeUser({ email: `bingobot.${b.id}.0@gmail.com`, lingotes: 5 }), ana = await makeUser({ lingotes: 5 });
    expect((await post(`/raffles/${b.slug}/bingo/buy`, { quantity: 1 }, { as: troll })).status).toBe(200);
    expect((await post(`/raffles/${b.slug}/bingo/buy`, { quantity: 1 }, { as: ana })).status).toBe(200);
    expect((await post(`/admin/raffles/${b.id}/bingo-testfill`, {}, { as: admin })).body.error).toBe("has_real_players");
    await post(`/admin/raffles/${b.id}/bingo-testclean`, {}, { as: admin });
    expect(await db.bingoCard.count({ where: { raffleId: b.id } })).toBe(2);
    // The real ones do close it, and leave without a trace.
    const c = await makeRaffle({ kind: "BINGO", ticketPrice: 1 });
    expect((await post(`/admin/raffles/${c.id}/bingo-testfill`, { count: 5, players: 2 }, { as: admin })).body.created).toBe(5);
    expect(await db.user.count({ where: { email: testbotEmail(c.id, 0) } })).toBe(1);
    expect((await post(`/raffles/${c.slug}/bingo/buy`, { quantity: 1 }, { as: ana })).body.error).toBe("raffle_not_open");
    expect((await post(`/admin/raffles/${c.id}/bingo-testclean`, {}, { as: admin })).body).toMatchObject({ cards: 5, users: 2 });
  });

  test("PayPal: money held for a week and a half still arrives, and once", async () => {
    const u = await makeUser();
    await post("/topups", { amountUsd: 1000, method: "PAYPAL" }, { as: u });
    const [id, order] = [...paypalOrders][0];
    order.approved = true; order.capture = "PENDING";
    await get(`/paypal/return?token=${id}`);
    const t0 = Date.now();
    for (let day = 1; day <= 10; day++) { await reconcileTopups(t0 + day * DAY); await expireAbandonedTopups(t0 + day * DAY); }
    expect((await db.topUp.findFirstOrThrow()).status).toBe("PENDING");
    order.capture = "COMPLETED";
    expect(await reconcileTopups(t0 + 11 * DAY)).toBe(1);
    expect(await reconcileTopups(t0 + 12 * DAY)).toBe(0);
    expect(await balanceOf(u.id)).toBe(100);
  });

  test("PayPal: an order that expired unpaid stops being chased; an old approved one is never charged", async () => {
    const u = await makeUser();
    await post("/topups", { amountUsd: 500, method: "PAYPAL" }, { as: u });
    await post("/topups", { amountUsd: 500, method: "PAYPAL" }, { as: u });
    const [[gone], [, late]] = [...paypalOrders];
    paypalOrders.delete(gone);
    late.approved = true;
    await reconcileTopups(Date.now() + 5 * DAY);
    expect(late.captured).toBe(false);
    expect((await db.topUp.findMany({ orderBy: { createdAt: "asc" } })).map((t) => t.status)).toEqual(["FAILED", "FAILED"]);
  });

  test("PayPal not answering is not the same as not paying", async () => {
    const u = await makeUser();
    await post("/topups", { amountUsd: 500, method: "PAYPAL" }, { as: u });
    const [id, order] = [...paypalOrders][0];
    order.approved = true; order.down = true;
    expect((await get(`/paypal/return?token=${id}`)).headers.get("location")).toContain("pp=pending");
    order.down = false;
    expect(await reconcileTopups(Date.now() + 10 * 60_000)).toBe(1);
    expect(await balanceOf(u.id)).toBe(50);
  });

  test("a receipt can't get a gateway payment approved by hand", async () => {
    const u = await makeUser();
    const t = await db.topUp.create({ data: { userId: u.id, amountUsd: 50000, lingotes: 5000, method: "PAYPAL", providerRef: "ORDER1" } });
    expect((await post(`/topups/${t.id}/proof`, { proofUrl: "https://x.com/a.png" }, { as: u })).body.error).toBe("not_a_manual_method");
    await post(`/topups/review?token=${encodeURIComponent(await makeScopedToken(t.id, "topup_review", 60_000))}`, { action: "accept" });
    expect(await balanceOf(u.id)).toBe(0);
  });

  test("entering raffles that won't make it mints no lingotes", async () => {
    const u = await makeUser({ lingotes: 500 });
    for (let i = 0; i < 3; i++) {
      const r = await makeRaffle({ ticketPrice: 1, totalTickets: 1000, minTickets: 900 });
      await post(`/raffles/${r.slug}/buy`, { quantity: 300 }, { as: u });
      expect(await balanceOf(u.id)).toBe(500);
      await refundRaffle(r.id);
      expect(await balanceOf(u.id)).toBe(500);
    }
    // Even if the gift was already spent somewhere else.
    const a = await makeRaffle({ ticketPrice: 1, totalTickets: 1000 }), b = await makeRaffle({ ticketPrice: 1, totalTickets: 1000 });
    await post(`/raffles/${a.slug}/buy`, { quantity: 500 }, { as: u });
    await post(`/raffles/${b.slug}/buy`, { quantity: 500 }, { as: u });
    await refundRaffle(a.id);
    expect(await balanceOf(u.id)).toBe(500);
    expect(await ledgerIsSound()).toBe(true);
  });

  test("a raffle postponed while the scheduler was busy is neither closed nor cancelled", async () => {
    const r = await makeRaffle({ minTickets: 50 }); // due a moment ago when the tick listed it; not any more
    expect(await freezeRaffle(r.id)).toMatchObject({ ok: false, reason: "not_due" });
    expect(await refundRaffle(r.id, { due: true })).toBe(null);
    expect((await db.raffle.findUniqueOrThrow({ where: { id: r.id } })).status).toBe("OPEN");
  });

  test("a draw left half-way by the previous release is sealed again", async () => {
    const r = await makeRaffle(), u = await makeUser({ lingotes: 5 });
    await post(`/raffles/${r.slug}/buy`, { quantity: 1 }, { as: u });
    await db.$executeRaw`UPDATE "Raffle" SET status = 'DRAWING', "closesAt" = now() - interval '6 minutes', "updatedAt" = now() - interval '5 minutes' WHERE id = ${r.id}`;
    expect(await recoverStuckDraws()).toBe(1);
    expect((await freezeRaffle(r.id)).ok).toBe(true);
    await roundHasPassed(r.id);
    expect(await executeDraw(r.id)).not.toBeNull();
  });

  test("publishing an old draft asks for a new date instead of cancelling it seconds later", async () => {
    const admin = await makeUser({ role: "ADMIN" }), closesAt = new Date(Date.now() - DAY);
    const d = await makeRaffle({ status: "DRAFT", closesAt });
    const patch = (body: any) => call("PATCH", `/admin/raffles/${d.id}`, { as: admin, body });
    expect((await patch({ status: "OPEN" })).body.error).toBe("date_in_past");
    expect((await patch({ status: "OPEN", closesAt: closesAt.toISOString() })).body.error).toBe("date_in_past");
    expect((await patch({ status: "OPEN", closesAt: new Date(Date.now() + DAY).toISOString() })).body.status).toBe("OPEN");
  });

  test("a new date brings its own reminders", async () => {
    const admin = await makeUser({ role: "ADMIN" }), u = await makeUser({ lingotes: 5 });
    const r = await makeRaffle({ closesAt: new Date(Date.now() + 55 * 60_000) });
    await post(`/raffles/${r.slug}/buy`, { quantity: 1 }, { as: u });
    await Bun.sleep(100); mailbox.length = 0;
    await notifyTick();
    await call("PATCH", `/admin/raffles/${r.id}`, { as: admin, body: { closesAt: new Date(Date.now() + 3 * DAY).toISOString() } });
    await notifyTick(Date.now() + 3 * DAY - 55 * 60_000);
    expect(mailbox.map((m) => m.subject.split(":")[0])).toEqual(["Falta una hora", "Falta una hora"]);
    await call("PATCH", `/admin/raffles/${r.id}`, { as: admin, body: { title: "Otro nombre" } });
    await notifyTick(Date.now() + 3 * DAY - 55 * 60_000);
    expect(mailbox.length).toBe(2);
  });

  test("cancelling by hand doesn't blame the participants", async () => {
    const admin = await makeUser({ role: "ADMIN" }), u = await makeUser({ lingotes: 50 });
    const r = await makeRaffle({ ticketPrice: 5, minTickets: 2 });
    await post(`/raffles/${r.slug}/buy`, { quantity: 4 }, { as: u });
    await Bun.sleep(100); mailbox.length = 0;
    await post(`/admin/raffles/${r.id}/cancel`, {}, { as: admin });
    await Bun.sleep(300);
    const mail = mailbox.find((m) => m.to === u.email)!;
    expect(mail.html).not.toContain("necesitaba");
    expect(mail.html).toContain("Tuvimos que cancelar");
    expect(mail.html).toContain("20 lingotes");
    expect(mail.html).toContain("Los 4 que te regalamos");
  });

  test("an email the provider accepted but didn't confirm isn't sent twice", async () => {
    provider.emailFails = 1;
    expect(await sendBatch([{ to: "a@gmail.com", subject: "s", html: "h" }, { to: "b@gmail.com", subject: "s", html: "h" }])).toBe(2);
    expect(mailbox.length).toBe(2);
    expect(provider.seenKeys.length).toBe(2);
    expect(new Set(provider.seenKeys).size).toBe(1);
  });

  test("gifts sent from two tabs at once arrive once", async () => {
    const admin = await makeUser({ role: "ADMIN" });
    for (let i = 0; i < 12; i++) await makeUser();
    const gift = () => post("/admin/gift-all?confirm=SEND", { lingotes: 5, tag: "navidad" }, { as: admin });
    const [a, b, c] = await Promise.all([gift(), gift(), gift()]);
    expect(a.body.credited + b.body.credited + c.body.credited).toBe(13);
    expect((await db.user.findMany()).every((u) => u.balance === 5)).toBe(true);
  }, 30_000);

  test("deleting a raffle never swallows a purchase made at that moment", async () => {
    const admin = await makeUser({ role: "ADMIN" });
    for (let i = 0; i < 12; i++) {
      const r = await makeRaffle({ ticketPrice: 5 }), u = await makeUser({ lingotes: 5 });
      const [buy, del] = await Promise.all([post(`/raffles/${r.slug}/buy`, { quantity: 1 }, { as: u }), call("DELETE", `/admin/raffles/${r.id}`, { as: admin })]);
      expect([buy.status === 200, del.status === 200]).toEqual(buy.status === 200 ? [true, false] : [false, true]);
      expect(await balanceOf(u.id)).toBe(buy.status === 200 ? 1 : 5);
    }
    expect(await ledgerIsSound()).toBe(true);
  }, 30_000);

  test("how many entries each person holds stays secret while a paid raffle is on sale", async () => {
    const u = await makeUser({ username: "ana", lingotes: 50 });
    const b = await makeRaffle({ kind: "BINGO", ticketPrice: 1 }), r = await makeRaffle({ ticketPrice: 1 }), free = await makeRaffle({ ticketPrice: 0 });
    await post(`/raffles/${b.slug}/bingo/buy`, { quantity: 7 }, { as: u });
    await post(`/raffles/${r.slug}/buy`, { quantity: 6 }, { as: u });
    await post(`/raffles/${free.slug}/buy`, { quantity: 2 }, { as: u });
    expect((await get(`/raffles/${b.slug}/bingo`)).body.participants).toMatchObject([{ nickname: u.nickname, cards: null }]);
    const p = (await get("/u/ana")).body;
    expect(p.profile.ticketsTotal).toBe(2);
    expect(p.feed.map((f: any) => f.quantity).sort()).toEqual([2, null, null]);
  });

  test("a purchase whose reply got lost isn't charged again when repeated", async () => {
    const u = await makeUser({ lingotes: 50 }), r = await makeRaffle({ ticketPrice: 5 }), b = await makeRaffle({ kind: "BINGO", ticketPrice: 5 });
    for (const [path, count] of [[`/raffles/${r.slug}/buy`, () => db.ticket.count({ where: { raffleId: r.id } })], [`/raffles/${b.slug}/bingo/buy`, () => db.bingoCard.count({ where: { raffleId: b.id } })]] as const) {
      const requestId = crypto.randomUUID(), before = await balanceOf(u.id);
      await Bun.sleep(50); mailbox.length = 0;
      const all = await Promise.all([1, 2, 3].map(() => post(path, { quantity: 2, requestId }, { as: u })));
      expect(all.map((x) => x.status)).toEqual([200, 200, 200]);
      expect(new Set(all.map((x) => JSON.stringify(x.body.numbers))).size).toBe(1);
      expect(all[0].body.numbers.length).toBe(2);
      expect(await count()).toBe(2);
      expect(await balanceOf(u.id)).toBe(before - 10 + 2);
      await Bun.sleep(150);
      expect(mailbox.length).toBe(1);
      // Without a key, or with another one, it's another purchase.
      expect((await post(path, { quantity: 1, requestId: crypto.randomUUID() }, { as: u })).status).toBe(200);
      expect(await count()).toBe(3);
    }
    // Even after the sale closed: they did buy, and deserve to know.
    const requestId = crypto.randomUUID(), c = await makeRaffle({ ticketPrice: 0 });
    const first = await post(`/raffles/${c.slug}/buy`, { quantity: 1, requestId }, { as: u });
    await db.raffle.update({ where: { id: c.id }, data: { status: "CLOSED" } });
    expect((await post(`/raffles/${c.slug}/buy`, { quantity: 1, requestId }, { as: u })).body.numbers).toEqual(first.body.numbers);
    expect(await ledgerIsSound()).toBe(true);
  });

  test("setting a balance from an old list doesn't take away a recharge", async () => {
    const admin = await makeUser({ role: "ADMIN" }), u = await makeUser({ lingotes: 10 });
    await db.user.update({ where: { id: u.id }, data: { balance: 110 } });
    expect((await post("/admin/set-balance", { email: u.email, lingotes: 20, expected: 10 }, { as: admin })).body).toEqual({ error: "balance_changed", balance: 110 });
    expect((await post("/admin/set-balance", { email: u.email, lingotes: 120, expected: 110 }, { as: admin })).body).toMatchObject({ before: 110, after: 120 });
  });

  test("a profile picture can't point anywhere but at a picture", async () => {
    const u = await makeUser(), set = async (avatarUrl: string) => (await call("PATCH", "/me/profile", { as: u, body: { avatarUrl } })).status;
    for (const ok of ["https://lh3.googleusercontent.com/a/ACg8ocK_x-1=s96-c", "https://lh3.googleusercontent.com/-XdUIqdMkCWA/AAAAAAAAAAI/AAAAAAAAAAA/4252rscbv5M/photo.jpg"]) expect(await set(ok)).toBe(200);
    for (const bad of ["https://lh3.googleusercontent.com/../../api/auth/logout", "https://lh3.googleusercontent.com/a/%2e%2e/x", "https://lh3.googleusercontent.com/a?x=1", "https://lh3.googleusercontent.com/a#x", "https://lh3.googleusercontent.com//evil.com/x", "https://lh3.googleusercontent.com/", "https://u:p@lh3.googleusercontent.com/a/b", "javascript:alert(1)"]) expect([bad, await set(bad)]).toEqual([bad, 422]);
  });

  test("the chat doesn't tell how many tickets someone holds either, until the draw", async () => {
    const u = await makeUser({ lingotes: 50 }), paid = await makeRaffle({ ticketPrice: 5 }), free = await makeRaffle({ ticketPrice: 0 });
    for (const r of [paid, free]) await post(`/raffles/${r.slug}/buy`, { quantity: 3 }, { as: u });
    const said = await post(`/raffles/${paid.slug}/chat`, { text: "hola" }, { as: u });
    expect(said.body.message.ticketNumbers).toEqual([0]);
    expect((await get(`/raffles/${paid.slug}/chat`)).body.messages[0].ticketNumbers).toEqual([0]);
    await Bun.sleep(1600);
    expect((await post(`/raffles/${free.slug}/chat`, { text: "hola" }, { as: u })).body.message.ticketNumbers.length).toBe(3);
    // During the show the numbers are needed, and they are public by then.
    await freezeRaffle(paid.id, { manual: true }); await roundHasPassed(paid.id); await executeDraw(paid.id); await Bun.sleep(1100);
    expect((await get(`/raffles/${paid.slug}/chat`)).body.messages[0].ticketNumbers.length).toBe(3);
  });

  test("a checkout nobody approved is over the next day; one PayPal holds isn't", async () => {
    const u = await makeUser();
    await post("/topups", { amountUsd: 500, method: "PAYPAL" }, { as: u });
    await post("/topups", { amountUsd: 1000, method: "PAYPAL" }, { as: u });
    const held = [...paypalOrders][1]; held[1].approved = true; held[1].capture = "PENDING";
    await get(`/paypal/return?token=${held[0]}`);
    await reconcileTopups(Date.now() + 2 * 3600_000);
    expect(await db.topUp.count({ where: { status: "PENDING" } })).toBe(2);
    await reconcileTopups(Date.now() + 1.5 * DAY);
    expect((await db.topUp.findMany({ orderBy: { amountUsd: "asc" } })).map((t) => t.status)).toEqual(["FAILED", "PENDING"]);
    // And if they did pay in the end, it still counts.
    [...paypalOrders][0][1].approved = true;
    await get(`/paypal/return?token=${[...paypalOrders][0][0]}`);
    expect(await balanceOf(u.id)).toBe(50);
  });

  test("cancelling several raffles with the same people at the same time works for all", async () => {
    const people = await Promise.all(Array.from({ length: 12 }, () => makeUser({ lingotes: 100 }))), raffles = await Promise.all(Array.from({ length: 4 }, () => makeRaffle({ ticketPrice: 5 })));
    for (const [i, r] of raffles.entries()) for (const u of i % 2 ? people : [...people].reverse()) await post(`/raffles/${r.slug}/buy`, { quantity: 1 }, { as: u });
    const res = await Promise.all(raffles.map((r) => refundRaffle(r.id)));
    expect(res.every((x) => x?.orders === 12 && x.lingotes === 60)).toBe(true);
    expect(await Promise.all(people.map((u) => balanceOf(u.id)))).toEqual(people.map(() => 100));
    expect(await ledgerIsSound()).toBe(true);
  }, 60_000);
});

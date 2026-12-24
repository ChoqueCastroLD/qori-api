import { beforeEach, describe, expect, test } from "bun:test";
import { call, db, get, HAS_DB, ledgerIsSound, makeRaffle, makeUser, paypalOrders, post, resetDb, mailbox } from "./helpers";
import { creditTopupIfPending } from "../src/lib/topups";
import { refundRaffle } from "../src/lib/draw";
import { expireAbandonedTopups, nextCheckDelay, reconcileTopups } from "../src/lib/reconcile";

const topupOf = (userId: string, over: any = {}) => db.topUp.create({ data: { userId, amountUsd: 500, lingotes: 50, method: "PAYPAL", ...over } });

describe.skipIf(!HAS_DB)("money", () => {
  beforeEach(resetDb);

  test("selling never exceeds the cap, however many people buy at once", async () => {
    const r = await makeRaffle({ totalTickets: 20, ticketPrice: 5 });
    const users = await Promise.all(Array.from({ length: 30 }, () => makeUser({ lingotes: 5 })));
    const res = await Promise.all(users.map((u) => post(`/raffles/${r.slug}/buy`, { quantity: 1 }, { as: u })));
    expect(res.filter((x) => x.status === 200).length).toBe(20);
    expect(res.filter((x) => x.body.error === "sold_out").length).toBe(10);
    const tickets = await db.ticket.findMany({ where: { raffleId: r.id } });
    expect(new Set(tickets.map((t) => t.number)).size).toBe(20);
    expect(await ledgerIsSound()).toBe(true);
  }, 30_000);

  test("one person clicking twice can't overspend or pass the per-user limit", async () => {
    const r = await makeRaffle({ ticketPrice: 5, maxTicketsPerUser: 3 });
    const u = await makeUser({ lingotes: 12 });
    const res = await Promise.all([1, 1, 1, 1, 1].map((q) => post(`/raffles/${r.slug}/buy`, { quantity: q }, { as: u })));
    expect(res.filter((x) => x.status === 200).length).toBeLessThanOrEqual(3);
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).balance).toBeGreaterThanOrEqual(0);
    expect(await ledgerIsSound()).toBe(true);
  });

  test("buying whole raffles, wrong kinds and closed raffles", async () => {
    const u = await makeUser({ lingotes: 10_000 });
    const all = await makeRaffle({ totalTickets: 1000, ticketPrice: 1 });
    const ok = await post(`/raffles/${all.slug}/buy`, { quantity: 1000 }, { as: u });
    expect(ok.body.numbers.length).toBe(1000);
    const bingo = await makeRaffle({ kind: "BINGO" });
    expect((await post(`/raffles/${bingo.slug}/buy`, { quantity: 1 }, { as: u })).body.error).toBe("raffle_not_found");
    const late = await makeRaffle({ closesAt: new Date(Date.now() - 1000) });
    expect((await post(`/raffles/${late.slug}/buy`, { quantity: 1 }, { as: u })).body.error).toBe("raffle_not_open");
    const blocked = await makeRaffle({ blocked: true });
    expect((await post(`/raffles/${blocked.slug}/buy`, { quantity: 1 }, { as: u })).body.error).toBe("raffle_blocked");
    expect((await post(`/raffles/${all.slug}/buy`, { quantity: 1 })).status).toBe(401);
  });

  test("a payment reported three times at once is credited once", async () => {
    const u = await makeUser();
    const t = await topupOf(u.id);
    const res = await Promise.all(Array.from({ length: 8 }, () => creditTopupIfPending(t.id, { memoLabel: "x" })));
    expect(res.filter(Boolean).length).toBe(1);
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).balance).toBe(50);
    expect(await db.ledgerEntry.count({ where: { refId: t.id } })).toBe(1);
  });

  test("late money on an abandoned top-up still counts; refunded never does", async () => {
    const u = await makeUser();
    expect(await creditTopupIfPending((await topupOf(u.id, { status: "FAILED" })).id, { memoLabel: "x" })).toBe(true);
    expect(await creditTopupIfPending((await topupOf(u.id, { status: "REFUNDED" })).id, { memoLabel: "x" })).toBe(false);
  });

  test("cancelling refunds everyone exactly once, even if pressed repeatedly", async () => {
    const r = await makeRaffle({ ticketPrice: 5 });
    const users = await Promise.all(Array.from({ length: 5 }, () => makeUser({ lingotes: 20 })));
    for (const u of users) await post(`/raffles/${r.slug}/buy`, { quantity: 2 }, { as: u });
    const res = await Promise.all(Array.from({ length: 5 }, () => refundRaffle(r.id)));
    expect(res.filter(Boolean)).toEqual([{ orders: 5, lingotes: 50 }]);
    for (const u of users) expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).balance).toBe(20); // as before entering: the bonus goes with the purchase
    expect(await ledgerIsSound()).toBe(true);
    expect((await post(`/raffles/${r.slug}/buy`, { quantity: 1 }, { as: users[0] })).body.error).toBe("raffle_not_open");
  });

  test("free raffles leave no zero-lingote movements in the wallet", async () => {
    const r = await makeRaffle({ ticketPrice: 0 });
    const u = await makeUser();
    await post(`/raffles/${r.slug}/buy`, { quantity: 1 }, { as: u });
    await refundRaffle(r.id);
    expect(await db.ledgerEntry.count({ where: { userId: u.id } })).toBe(0);
  });

  test("PayPal: happy path, and the buyer reloading the return page", async () => {
    const u = await makeUser();
    const start = await post("/topups", { amountUsd: 500, method: "PAYPAL" }, { as: u });
    expect(start.body.checkoutUrl).toContain("paypal.test");
    const [id, order] = [...paypalOrders][0];
    expect((await get(`/paypal/return?token=${id}`)).headers.get("location")).toContain("pp=failure"); // not approved
    order.approved = true;
    expect((await get(`/paypal/return?token=${id}`)).headers.get("location")).toContain("pp=success");
    expect((await get(`/paypal/return?token=${id}`)).headers.get("location")).toContain("pp=success");
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).balance).toBe(50);
    const row = await db.topUp.findFirstOrThrow();
    expect([row.status, row.grossAmount, row.feeAmount]).toEqual(["PAID", 500, 35]);
  });

  test("PayPal: money on hold is not credited until it clears", async () => {
    const u = await makeUser();
    await post("/topups", { amountUsd: 1000, method: "PAYPAL" }, { as: u });
    const [id, order] = [...paypalOrders][0];
    order.approved = true; order.capture = "PENDING";
    expect((await get(`/paypal/return?token=${id}`)).headers.get("location")).toContain("pp=pending");
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).balance).toBe(0);
    order.capture = "COMPLETED";
    await db.topUp.updateMany({ data: { createdAt: new Date(Date.now() - 600_000) } });
    expect(await reconcileTopups()).toBe(1);
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).balance).toBe(100);
  });

  test("PayPal: an order that doesn't cover the package is refused", async () => {
    const u = await makeUser();
    await post("/topups", { amountUsd: 5000, method: "PAYPAL" }, { as: u });
    const [id, order] = [...paypalOrders][0];
    order.approved = true; order.value = "1.00";
    await get(`/paypal/return?token=${id}`);
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).balance).toBe(0);
  });

  test("PayPal: a tab closed before coming back is credited by reconciliation, with backoff", async () => {
    const u = await makeUser();
    await post("/topups", { amountUsd: 500, method: "PAYPAL" }, { as: u });
    [...paypalOrders.values()][0].approved = true;
    expect(await reconcileTopups()).toBe(0); // too recent
    await db.topUp.updateMany({ data: { createdAt: new Date(Date.now() - 600_000) } });
    expect(await reconcileTopups()).toBe(1);
    expect(nextCheckDelay(0)).toBe(180_000);
    expect(nextCheckDelay(20)).toBe(6 * 3600_000);
  });

  test("retired methods and made-up packages are refused", async () => {
    const u = await makeUser();
    expect((await post("/topups", { amountUsd: 500, method: "YAPE" }, { as: u })).body.error).toBe("method_unavailable");
    expect((await post("/topups", { amountUsd: 777, method: "PAYPAL" }, { as: u })).body.error).toBe("invalid_package");
  });

  test("abandoned checkouts expire after a week, ones with a receipt don't", async () => {
    const u = await makeUser();
    const old = { createdAt: new Date(Date.now() - 8 * 86_400_000) };
    await topupOf(u.id, old); await topupOf(u.id, { ...old, method: "CRYPTO", proofUrl: "TX123" }); await topupOf(u.id);
    // PayPal can still tell us about this one.
    const held = await topupOf(u.id, { ...old, providerRef: "ORDER9" });
    expect(await expireAbandonedTopups()).toBe(1);
    expect((await db.topUp.findUniqueOrThrow({ where: { id: held.id } })).status).toBe("PENDING");
    expect(await expireAbandonedTopups(Date.now() + 25 * 86_400_000)).toBe(2); // that one, and the recent one
  });

  test("a review link opened by a mail scanner approves nothing", async () => {
    const { makeScopedToken } = await import("../src/lib/emailToken");
    const u = await makeUser();
    const t = await topupOf(u.id, { method: "YAPE" });
    const path = `/topups/review?token=${encodeURIComponent(await makeScopedToken(t.id, "topup_review", 60_000))}`;
    expect((await get(path)).body).toContain("Aprobar y acreditar");
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).balance).toBe(0);
    await post(path, { action: "accept" });
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).balance).toBe(50);
  });

  test("the referrer is paid once, only for a friend who paid real money", async () => {
    const boss = await makeUser();
    const friend = await makeUser({ referredById: boss.id, lingotes: 100 });
    const free = await makeRaffle({ ticketPrice: 0 }), paid = await makeRaffle({ ticketPrice: 5 });
    const balance = async () => (await db.user.findUniqueOrThrow({ where: { id: boss.id } })).balance;
    await post(`/raffles/${free.slug}/buy`, { quantity: 1 }, { as: friend });
    await post(`/raffles/${paid.slug}/buy`, { quantity: 1 }, { as: friend }); // gifted lingotes
    expect(await balance()).toBe(0);
    await creditTopupIfPending((await topupOf(friend.id)).id, { memoLabel: "x" });
    await Promise.all([1, 1].map(() => post(`/raffles/${paid.slug}/buy`, { quantity: 1 }, { as: friend })));
    await post(`/raffles/${paid.slug}/buy`, { quantity: 1 }, { as: friend });
    expect(await balance()).toBe(10);
  });

  test("set-balance and gifts go through the ledger, and gifts don't repeat", async () => {
    const admin = await makeUser({ role: "ADMIN" });
    const u = await makeUser({ lingotes: 7 });
    expect((await post("/admin/set-balance", { email: u.email, lingotes: 40 }, { as: admin })).body).toMatchObject({ before: 7, after: 40 });
    const gift = { lingotes: 5, tag: "navidad" };
    expect((await post("/admin/gift-all", gift, { as: admin })).body.dryRun).toBe(true);
    await post("/admin/gift-all?confirm=SEND", gift, { as: admin });
    await post("/admin/gift-all?confirm=SEND", gift, { as: admin });
    expect((await db.user.findUniqueOrThrow({ where: { id: u.id } })).balance).toBe(45);
    expect(await ledgerIsSound()).toBe(true);
    expect(await db.adminLog.count()).toBeGreaterThan(0);
  });
});

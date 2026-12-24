import { beforeEach, describe, expect, test } from "bun:test";
import { call, db, get, HAS_DB, makeRaffle, makeUser, mailbox, post, resetDb, roundHasPassed } from "./helpers";
import { cardsRoot, executeDraw, freezeRaffle, recoverStuckDraws, splitPrize, ticketsRoot } from "../src/lib/draw";
import { drawTick, housekeeping, notifyTick } from "../src/scheduler";
import { hmacSha256Hex, sha256Hex } from "../src/fair";
import { generateShowFor } from "../src/show";
import { ballOrder, colsToCard, completionIndex } from "../src/lib/bingo";
import { roundAfter, timeOfRound } from "../src/lib/drand";
import { showDurationMs } from "../src/lib/showTiming";
import { bustRafflesCache } from "../src/lib/rafflesCache";
import { bustBingo } from "../src/lib/bingoLive";

const raffleOf = (id: string) => db.raffle.findUniqueOrThrow({ where: { id } });
async function sell(slug: string, people: number, each = 1, path = "buy") {
  const users = [];
  for (let i = 0; i < people; i++) {
    const u = await makeUser({ lingotes: 500 });
    const r = await post(`/raffles/${slug}/${path}`, { quantity: each }, { as: u });
    if (r.status !== 200) throw new Error(JSON.stringify(r.body));
    users.push(u);
  }
  await Bun.sleep(150); // purchase emails are sent in the background
  return users;
}
/** Seal + draw without waiting for the real clock. */
async function drawNow(id: string) {
  expect((await freezeRaffle(id, { manual: true })).ok).toBe(true);
  await roundHasPassed(id);
  const res = await executeDraw(id);
  expect(res).not.toBeNull();
  return res!;
}
/** Move a reveal into the past, as if everybody had already watched it. */
async function finishReveal(id: string, msAgo = 60_000) {
  const r = await raffleOf(id);
  if (r.kind === "BINGO") {
    const g = await db.bingoGame.findUniqueOrThrow({ where: { raffleId: id } });
    const shift = g.endsAt!.getTime() - Date.now() + msAgo;
    await db.bingoGame.update({ where: { id: g.id }, data: { startsAt: new Date(g.startsAt.getTime() - shift), endsAt: new Date(g.endsAt!.getTime() - shift) } });
  } else {
    await db.drawShow.update({ where: { raffleId: id }, data: { endsAt: new Date(Date.now() - msAgo) } });
  }
  bustRafflesCache(); bustBingo(r.slug);
}

describe.skipIf(!HAS_DB)("draws", () => {
  beforeEach(resetDb);

  test("the list is sealed and published BEFORE the round that decides exists", async () => {
    const r = await makeRaffle();
    await sell(r.slug, 4);
    const res = await freezeRaffle(r.id, { manual: true });
    if (!res.ok) throw new Error("not frozen");
    const sealed = await raffleOf(r.id);
    expect(sealed.status).toBe("CLOSED");
    expect(timeOfRound(Number(sealed.drandRound))).toBeGreaterThan(sealed.frozenAt!.getTime());
    expect(Number(sealed.drandRound)).toBe(roundAfter(sealed.frozenAt!.getTime()));
    // Anyone can read the commitment on the page before the round is out.
    const pub = (await get(`/raffles/${r.slug}`)).body;
    expect(pub.fairness.ticketsRoot).toBe(sealed.ticketsRoot);
    expect(pub.fairness.serverSeed).toBe(null);
    // And drawing right now is impossible: the randomness hasn't been emitted.
    expect(await executeDraw(r.id)).toBe(null);
    const late = await makeUser({ lingotes: 100 });
    expect((await post(`/raffles/${r.slug}/buy`, { quantity: 1 }, { as: late })).body.error).toBe("raffle_not_open");
  });

  test("a draw can be reproduced from public data alone", async () => {
    const r = await makeRaffle({ winnersCount: 2 });
    await sell(r.slug, 9, 3);
    await drawNow(r.id);
    await finishReveal(r.id);
    const pub = (await get(`/raffles/${r.slug}`)).body, sh = (await get(`/raffles/${r.slug}/show`)).body, f = pub.fairness;
    expect(await sha256Hex(f.serverSeed)).toBe(f.commitment);
    expect(await ticketsRoot(sh.participants)).toBe(f.ticketsRoot);
    const digest = await hmacSha256Hex(f.serverSeed, `${f.drandRound}:${f.drandValue}:${f.ticketsRoot}`);
    expect(digest).toBe(f.drawDigest);
    const show = generateShowFor(f.showVersion, { digest, ticketCount: sh.participants.length, winnersCount: pub.winnersCount, games: pub.games, finale: pub.finale });
    expect(show.winners.map((i) => sh.participants[i].number)).toEqual(pub.winners.map((w: any) => w.ticketNumber));
    // The server endpoint for API users agrees.
    const v = await post("/verify-show", { serverSeed: f.serverSeed, commitment: f.commitment, publicEntropy: `${f.drandRound}:${f.drandValue}:${f.ticketsRoot}`, ticketCount: 27, winnersCount: 2, games: pub.games, finale: pub.finale, showVersion: f.showVersion });
    expect(v.body.winners).toEqual(show.winners);
  });

  test("the winner stays secret everywhere until the show ends", async () => {
    const r = await makeRaffle();
    const users = await sell(r.slug, 6);
    await drawNow(r.id);
    const winner = await db.winner.findFirstOrThrow({ where: { raffleId: r.id } });
    const as = users.find((u) => u.id === winner.userId)!;
    const [detail, list, wins, tickets, me] = await Promise.all([get(`/raffles/${r.slug}`), get("/raffles"), get("/me/wins", { as }), get("/me/tickets", { as }), get("/auth/me", { as })]);
    for (const x of [detail.body, list.body.find((y: any) => y.slug === r.slug)]) {
      expect(x.status).toBe("DRAWING");
      expect(x.winners).toEqual([]);
      expect([x.fairness.serverSeed, x.fairness.drandValue, x.fairness.drawDigest]).toEqual([null, null, null]);
    }
    expect(wins.body.wins).toEqual([]);
    expect(me.body.user.unclaimedPrizes).toBe(0); // it's on every page, next to the balance
    expect(tickets.body.tickets.every((t: any) => t.win === null)).toBe(true);
    expect((await get(`/raffles/active`)).body.raffles.map((x: any) => x.slug)).toContain(r.slug); // shown as live
    await finishReveal(r.id);
    expect((await get(`/raffles/${r.slug}`)).body.winners.length).toBe(1);
    expect((await get("/me/wins", { as })).body.wins[0].claimCode).toMatch(/^QORI-/);
    expect((await get("/auth/me", { as })).body.user.unclaimedPrizes).toBe(1);
    expect(me.body.user.balance).toBeGreaterThan(0);
  });

  test("the stored window matches how long the show really lasts", async () => {
    const r = await makeRaffle();
    await sell(r.slug, 5);
    await drawNow(r.id);
    const s = await db.drawShow.findUniqueOrThrow({ where: { raffleId: r.id } });
    expect(s.endsAt!.getTime() - s.startsAt.getTime()).toBe(showDurationMs(s.stages as any));
  });

  test("two schedulers racing draw once; a crash half-way is recovered", async () => {
    const r = await makeRaffle();
    await sell(r.slug, 5);
    await freezeRaffle(r.id, { manual: true }); await roundHasPassed(r.id);
    const res = await Promise.all(Array.from({ length: 6 }, () => executeDraw(r.id)));
    expect(res.filter(Boolean).length).toBe(1);
    expect(await db.winner.count({ where: { raffleId: r.id } })).toBe(1);

    const c = await makeRaffle();
    await sell(c.slug, 3);
    await freezeRaffle(c.id, { manual: true }); await roundHasPassed(c.id);
    await db.$executeRaw`UPDATE "Raffle" SET status = 'DRAWING', "updatedAt" = now() - interval '5 minutes' WHERE id = ${c.id}`;
    expect(await recoverStuckDraws()).toBe(1);
    expect(await executeDraw(c.id)).not.toBeNull();
  });

  test("a list tampered with after being sealed refuses to draw", async () => {
    const r = await makeRaffle();
    await sell(r.slug, 4);
    await freezeRaffle(r.id, { manual: true }); await roundHasPassed(r.id);
    await db.ticket.deleteMany({ where: { raffleId: r.id, number: (await db.ticket.findFirstOrThrow({ where: { raffleId: r.id } })).number } });
    await expect(executeDraw(r.id)).rejects.toThrow("changed after it was sealed");
    expect((await raffleOf(r.id)).status).toBe("CLOSED");
  });

  test("scheduler: draws what's due, cancels what fell short (refund + email), handles empty ones", async () => {
    const past = new Date(Date.now() - 1000), soon = new Date(Date.now() + 3600_000);
    const good = await makeRaffle(), short = await makeRaffle({ minTickets: 50 }), empty = await makeRaffle({ minTickets: 0, closesAt: past });
    await sell(good.slug, 3);
    const [loser] = await sell(short.slug, 1, 2);
    const next = await makeRaffle({ title: "El siguiente", closesAt: soon });
    await db.raffle.updateMany({ where: { id: { in: [good.id, short.id] } }, data: { closesAt: past } });
    mailbox.length = 0;
    await drawTick();
    expect((await raffleOf(good.id)).status).toBe("CLOSED");
    expect((await raffleOf(short.id)).status).toBe("CANCELLED");
    expect((await raffleOf(empty.id)).status).toBe("CANCELLED"); // used to loop forever
    await roundHasPassed(good.id);
    await drawTick();
    expect((await raffleOf(good.id)).status).toBe("DRAWN");
    await Bun.sleep(400);
    const mail = mailbox.find((m) => m.to === loser.email);
    expect(mail?.subject).toContain("te devolvimos tus lingotes");
    expect(mail?.html).toContain("10 lingotes");
    expect(mail?.html).toContain(next.title);
  });

  test("winners and everyone else are emailed after the reveal, even with many past raffles", async () => {
    // The old notifier looked at 20 raffles in no particular order.
    for (let i = 0; i < 25; i++) await makeRaffle({ status: "DRAWN", drawnAt: new Date(Date.now() - 86_400_000), slug: `old-${i}` });
    const r = await makeRaffle();
    const users = await sell(r.slug, 5);
    await drawNow(r.id);
    mailbox.length = 0;
    await notifyTick();
    expect(mailbox.length).toBe(0); // the show is still on
    await finishReveal(r.id);
    await notifyTick(); await notifyTick();
    const w = await db.winner.findFirstOrThrow({ where: { raffleId: r.id } });
    const won = mailbox.filter((m) => m.subject.startsWith("Ganaste"));
    expect(won.length).toBe(1);
    expect(won[0].to).toBe(users.find((u) => u.id === w.userId)!.email);
    expect(won[0].html).toContain(w.claimCode!);
    expect(w.notifiedAt).not.toBeNull();
    expect(mailbox.filter((m) => m.subject.startsWith("Resultado")).length).toBe(4);
  });

  test("results that are old news are not sent", async () => {
    const r = await makeRaffle();
    await sell(r.slug, 3);
    await drawNow(r.id);
    await finishReveal(r.id, 7 * 3600_000);
    mailbox.length = 0;
    await notifyTick();
    expect(mailbox.length).toBe(0);
  });

  test("reminders: one an hour before, one minutes before, for tickets and bingo", async () => {
    const a = await makeRaffle({ closesAt: new Date(Date.now() + 55 * 60_000) });
    const b = await makeRaffle({ kind: "BINGO", ticketPrice: 1, closesAt: new Date(Date.now() + 40 * 60_000) });
    const [ua] = await sell(a.slug, 1), [ub] = await sell(b.slug, 1, 1, "bingo/buy");
    mailbox.length = 0;
    await notifyTick(); await notifyTick();
    expect(mailbox.map((m) => [m.to, m.subject.split(":")[0]]).sort()).toEqual([[ua.email, "Falta una hora"], [ub.email, "Faltan 40 minutos"]].sort());
    mailbox.length = 0;
    await notifyTick(Date.now() + 36 * 60_000);
    expect(mailbox.map((m) => m.to)).toEqual([ub.email]);
    expect(mailbox[0].subject).toContain("Empieza en minutos");
  });

  test("housekeeping clears expired sessions", async () => {
    const u = await makeUser();
    await db.session.updateMany({ where: { userId: u.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await housekeeping();
    expect(await db.session.count()).toBe(0);
  });
});

describe.skipIf(!HAS_DB)("bingo", () => {
  beforeEach(resetDb);
  const bingo = (over = {}) => makeRaffle({ kind: "BINGO", games: [], finale: null, showVersion: null, ticketPrice: 2, bingoIntervalSec: 10, ...over });

  test("cards: caps, uniqueness, editing within the rules and only while allowed", async () => {
    const r = await bingo({ totalTickets: 30, maxTicketsPerUser: 5 });
    const [u, other] = [await makeUser({ lingotes: 100 }), await makeUser({ lingotes: 100 })];
    expect((await post(`/raffles/${r.slug}/bingo/buy`, { quantity: 5 }, { as: u })).body.numbers).toEqual([1, 2, 3, 4, 5]);
    expect((await post(`/raffles/${r.slug}/bingo/buy`, { quantity: 1 }, { as: u })).body.error).toBe("per_user_limit");
    await post(`/raffles/${r.slug}/bingo/buy`, { quantity: 1 }, { as: other });
    const cards = (await get(`/raffles/${r.slug}/bingo/cards`, { as: u })).body.cards;
    const cols = (c: any) => ({ B: c.B, I: c.I, N: c.N.filter((x: any) => x != null), G: c.G, O: c.O });
    const patch = (id: string, b: any, as = u) => call("PATCH", `/bingo/cards/${id}`, { as, body: { cols: b } });

    const spare = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15].find((n) => !cards[0].B.includes(n))!;
    const next = { ...cols(cards[0]), B: [spare, ...cards[0].B.slice(1)] };
    expect((await patch(cards[0].id, next)).status).toBe(200);
    expect((await get(`/raffles/${r.slug}/bingo/cards`, { as: u })).body.cards[0].B[0]).toBe(spare);
    expect((await patch(cards[1].id, next)).body.error).toBe("duplicate_card");
    expect((await patch(cards[0].id, { ...next, B: [99, 2, 3, 4, 5] })).body.error).toBe("invalid_card");
    expect((await patch(cards[0].id, { ...next, B: [1, 1, 3, 4, 5] })).body.error).toBe("invalid_card");
    expect((await patch(cards[0].id, next, other)).status).toBe(404); // someone else's card
    expect((await post(`/bingo/cards/${cards[2].id}/regenerate`, {}, { as: u })).status).toBe(200);
    await db.raffle.update({ where: { id: r.id }, data: { closesAt: new Date(Date.now() + 4 * 60_000) } });
    expect((await patch(cards[0].id, cols(cards[0]))).body.error).toBe("edit_closed");
  });

  test("live state hides the future, then a finished game can be audited end to end", async () => {
    const r = await bingo();
    const users = await sell(r.slug, 6, 2, "bingo/buy");
    await drawNow(r.id);
    const live = (await get(`/raffles/${r.slug}/bingo?vid=abc`, { as: users[0] })).body;
    expect(live.status).toBe("drawing");
    expect([live.drawnBalls, live.winners, live.fairness.serverSeed, live.fairness.digest]).toEqual([[], undefined, null, null]);
    expect((await get(`/raffles/${r.slug}/bingo/audit`)).status).toBe(409);
    expect((await get(`/raffles/${r.slug}`)).body.fairness.serverSeed).toBe(null); // this one leaked before
    expect((await get("/raffles")).body[0].status).toBe("DRAWING");

    // 3 balls in: exactly the first three of the order are out.
    const g = await db.bingoGame.findUniqueOrThrow({ where: { raffleId: r.id } });
    await db.bingoGame.update({ where: { id: g.id }, data: { startsAt: new Date(g.startsAt.getTime() - 35_000), endsAt: new Date(g.endsAt!.getTime() - 35_000) } });
    bustBingo(r.slug);
    const mid = (await get(`/raffles/${r.slug}/bingo`)).body;
    expect(mid.drawnBalls).toEqual(g.ballOrder.slice(0, 3));
    expect(mid.currentBall.number).toBe(g.ballOrder[2]);
    expect(mid.nextBallInMs).toBeLessThanOrEqual(10_000);

    await finishReveal(r.id);
    const a = (await get(`/raffles/${r.slug}/bingo/audit`)).body, f = a.fairness;
    expect(await sha256Hex(f.serverSeed)).toBe(f.commitment);
    expect(await cardsRoot(a.cards)).toBe(f.ticketsRoot);
    const digest = await hmacSha256Hex(f.serverSeed, `${f.drandRound}:${f.drandValue}:${f.ticketsRoot}`);
    expect(ballOrder(digest)).toEqual(a.balls);
    const ends = a.cards.map((c: any) => completionIndex(colsToCard(c.cols), a.balls));
    const best = Math.min(...ends);
    expect(a.cards.filter((_: any, i: number) => ends[i] === best).map((c: any) => c.seq)).toEqual(a.cards.filter((c: any) => c.won).map((c: any) => c.seq));
    const end = (await get(`/raffles/${r.slug}/bingo`)).body;
    expect(end.status).toBe("finished");
    expect(end.drawnBalls.length).toBe(best + 1);
    expect(end.winners[0].userId).toBe(a.cards.find((c: any) => c.won).ownerId);
    const champion = users.find((u) => u.id === end.winners[0].userId)!;
    expect((await get(`/raffles/${r.slug}/bingo`, { as: champion })).body.me.win.claimCode).toMatch(/^QORI-/);
    expect((await get("/me/wins", { as: champion })).body.wins[0].kind).toBe("BINGO");
    // Ties split the prize, and the parts always add up to it.
    expect((await db.bingoWin.aggregate({ _sum: { shareUsd: true } }))._sum.shareUsd).toBe(5000);
  });

  test("the bingo winner is emailed with the claim code, the rest with how close they got", async () => {
    const r = await bingo();
    const users = await sell(r.slug, 4, 1, "bingo/buy");
    await drawNow(r.id); await finishReveal(r.id);
    mailbox.length = 0;
    await notifyTick();
    const wins = await db.bingoWin.findMany(); // more than one on a tie
    for (const w of wins) {
      const mail = mailbox.find((m) => m.subject.startsWith("Ganaste") && m.to === users.find((u) => u.id === w.userId)!.email)!;
      expect(mail.html).toContain(w.claimCode!);
      expect(w.notifiedAt).not.toBeNull();
    }
    const rest = mailbox.filter((m) => m.subject.startsWith("Resultado"));
    expect(rest.length).toBe(4 - wins.length);
    if (rest[0]) expect(rest[0].html).toMatch(/un solo número|le faltaron \d+ números/);
  });

  test("a delivered prize is never asked to be claimed again", async () => {
    const r = await bingo();
    await sell(r.slug, 2, 1, "bingo/buy");
    await drawNow(r.id); await finishReveal(r.id);
    await db.bingoWin.updateMany({ data: { prizeStatus: "DELIVERED" } });
    mailbox.length = 0;
    await notifyTick();
    expect(mailbox.some((m) => m.subject.startsWith("Ganaste"))).toBe(false);
  });

  test("rehearsal bots and real players never meet", async () => {
    const admin = await makeUser({ role: "ADMIN", lingotes: 50 }), real = await makeUser({ lingotes: 50 });
    const r = await bingo();
    expect((await post(`/admin/raffles/${r.id}/bingo-testfill`, { count: 20, players: 4 }, { as: admin })).body.created).toBe(20);
    expect((await post(`/raffles/${r.slug}/bingo/buy`, { quantity: 1 }, { as: real })).body.error).toBe("raffle_not_open");
    expect((await post(`/raffles/${r.slug}/bingo/buy`, { quantity: 1 }, { as: admin })).status).toBe(200);
    const live = await bingo();
    await post(`/raffles/${live.slug}/bingo/buy`, { quantity: 1 }, { as: real });
    expect((await post(`/admin/raffles/${live.id}/bingo-testfill`, {}, { as: admin })).body.error).toBe("has_real_players");
    expect((await post(`/admin/raffles/${r.id}/bingo-testclean`, {}, { as: admin })).body).toMatchObject({ cards: 20, users: 4 });
  });

  test("a split prize always adds up", () => {
    for (const [cents, n] of [[5000, 3], [1000, 7], [1, 4], [55000, 3]]) expect(splitPrize(cents, n).reduce((a, b) => a + b, 0)).toBe(cents);
  });
});

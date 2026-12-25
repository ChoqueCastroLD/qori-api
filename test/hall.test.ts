import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { app, db, get, HAS_DB, makeRaffle, makeUser, post, resetDb } from "./helpers";
import { ballOrder, cardKey, cardToCols, completionIndex, generateCard, letterOf, rngFromHex, type Column } from "../src/lib/bingo";
import { bustBingo } from "../src/lib/bingoLive";
import { castGuess } from "../src/lib/guess";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const STEP = 6; // seconds between balls, the shortest there is
/** The letter shows this long after its ball comes out (site: bingo/clock.ts). */
const LETTER = 1350 * ((STEP * 1000 * 0.78) / 5300);

/** A bingo being played: `out` balls are out and the next is due in `inMs`. */
async function playing(owners: string[], out: number, inMs: number) {
  const hex = "5eed".repeat(16), rand = rngFromHex(hex), balls = ballOrder(hex);
  const r = await makeRaffle({ kind: "BINGO", ticketPrice: 0, bingoIntervalSec: STEP, status: "DRAWN", drawnAt: new Date(), drawDigest: hex, games: [], finale: null });
  const cards = owners.map((ownerId, i) => { const c = generateCard(rand); return { raffleId: r.id, ownerId, seq: i + 1, cols: cardToCols(c) as any, key: cardKey(c), done: completionIndex(c, balls) }; });
  await db.bingoCard.createMany({ data: cards.map(({ done, ...c }) => c) });
  const last = Math.min(...cards.map((c) => c.done)), startsAt = new Date(Date.now() + inMs - (out + 1) * STEP * 1000);
  await db.bingoGame.create({ data: { raffleId: r.id, ballOrder: balls, intervalSec: STEP, startsAt, endsAt: new Date(startsAt.getTime() + (last + 1) * STEP * 1000) } });
  for (const [i, c] of cards.filter((c) => c.done === last).entries()) { const card = await db.bingoCard.findFirstOrThrow({ where: { raffleId: r.id, seq: c.seq } }); await db.bingoWin.create({ data: { raffleId: r.id, cardId: card.id, userId: c.ownerId, position: i + 1, shareUsd: 5000 } }); }
  bustBingo(r.slug);
  return { ...r, balls, last, cards };
}

/** Set the clock of a game: `out` balls are out and the next is due in `inMs`. (On
 * a busy machine preparing it takes longer than the moment being tested.) */
async function nextBallIn(g: { id: string; slug: string; last: number }, out: number, inMs: number): Promise<number> {
  const due = Date.now() + inMs, startsAt = new Date(due - (out + 1) * STEP * 1000);
  await db.bingoGame.update({ where: { raffleId: g.id }, data: { startsAt, endsAt: new Date(startsAt.getTime() + (g.last + 1) * STEP * 1000) } });
  bustBingo(g.slug);
  await get(`/raffles/${g.slug}/bingo`); // read again, so nobody waits for it
  return due;
}
/** Wait for something to happen. */
async function until<T>(read: () => T | undefined, ms = 8000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(15)) { const x = read(); if (x !== undefined) return x; }
  throw new Error("it never happened");
}

let port = 0;
/** Somebody in the hall: what they send and everything they're told. */
async function inHall(slug: string, who?: { cookie: string }) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/live`, { headers: { origin: "https://qori.test", ...(who ? { cookie: who.cookie } : {}) } } as any), told: any[] = [];
  ws.onmessage = (e) => told.push({ ...JSON.parse(String(e.data)), at: Date.now() });
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  const send = (o: unknown) => ws.send(JSON.stringify(o));
  send({ t: "join", slug });
  await until(() => told.find((e) => e.t === "viewers")); // told once a second to the whole room: we're in
  return { send, told, of: (t: string) => told.filter((e) => e.t === t), close: () => ws.close() };
}

describe.skipIf(!HAS_DB)("in the bingo hall", () => {
  beforeAll(() => { app.listen({ port: 0, hostname: "127.0.0.1" }); port = app.server!.port!; });
  afterAll(() => { app.stop(true); });
  beforeEach(resetDb);

  test("everybody guesses the next letter, and only learns how it went once the letter is on screen", async () => {
    const ana = await makeUser({ nickname: "Ana" }), luis = await makeUser({ nickname: "Luis" }), g = await playing([ana.id, luis.id], 3, 5000);
    const right = letterOf(g.balls[3]), wrong = (["B", "I", "N", "G", "O"] as Column[]).find((l) => l !== right)!;
    const [a, l, visitor] = [await inHall(g.slug, ana), await inHall(g.slug, luis), await inHall(g.slug)], due = await nextBallIn(g, 3, 2500);
    a.send({ t: "guess", letter: wrong });
    a.send({ t: "guess", letter: right }); // changed her mind: one vote, the last
    l.send({ t: "guess", letter: wrong });
    visitor.send({ t: "guess", letter: right });
    visitor.send({ t: "guess", letter: "X" });
    const votes = await until(() => l.of("guesses").find((v) => v.votes[right] + v.votes[wrong] === 3));
    expect(votes).toMatchObject({ slug: g.slug, ball: 4, votes: { [right]: 2, [wrong]: 1 } });
    // Back after a reload: her choice is still there.
    expect((await get(`/raffles/${g.slug}/bingo`, { as: ana })).body.guess).toMatchObject({ ball: 4, me: { letter: right, hits: 0, streak: 0 } });

    const end = await until(() => l.of("guessed")[0]);
    expect(end).toMatchObject({ ball: 4, right: 2, total: 3, users: [ana.id], top: [{ userId: ana.id, nickname: "Ana", hits: 1 }] });
    expect(end.at).toBeGreaterThanOrEqual(due + LETTER - 5); // never a spoiler
    expect((await get(`/raffles/${g.slug}/bingo`, { as: ana })).body.guess).toMatchObject({ ball: 5, votes: { [right]: 0 }, me: { letter: null, hits: 1, streak: 1 }, top: [{ nickname: "Ana" }] });
    expect((await get(`/raffles/${g.slug}/bingo`, { as: luis })).body.guess.me).toEqual({ letter: null, hits: 0, streak: 0 });
    for (const x of [a, l, visitor]) x.close();
  });

  test("nobody can guess at the last instant, nor when there's nothing left to guess", async () => {
    const ana = await makeUser(), g = await playing([ana.id], 3, 5000), who = { key: ana.id, userId: ana.id, name: "Ana" };
    const due = await nextBallIn(g, 3, 60_000);
    expect(await castGuess(g.slug, who, "B", due - 1000)).toBe(true);
    expect(await castGuess(g.slug, who, "I", due - 150)).toBe(false);
    await nextBallIn(g, 75, 3000); // over
    expect(await castGuess(g.slug, who, "B")).toBe(false);
    expect((await get(`/raffles/${g.slug}/bingo`)).body.guess).toBeNull();
    expect(await castGuess("no-existe", who, "B")).toBe(false);
  });

  test("an emoji can be thrown at somebody, but not by who isn't allowed to talk", async () => {
    const ana = await makeUser(), troll = await makeUser({ canChat: false }), g = await playing([ana.id], 3, 5000);
    const [a, x, visitor] = [await inHall(g.slug, ana), await inHall(g.slug, troll), await inHall(g.slug)];
    a.send({ t: "react", emoji: "🍀", to: troll.id });
    x.send({ t: "react", emoji: "🔥", to: ana.id });
    visitor.send({ t: "react", emoji: "🎉" }); // needs an account
    a.send({ t: "react", emoji: "💩" }); // not one of ours
    await until(() => visitor.of("reacts").flatMap((e) => e.list)[1]);
    await sleep(260);
    expect(visitor.of("reacts").flatMap((e) => e.list)).toEqual([{ emoji: "🍀", userId: ana.id, to: troll.id }, { emoji: "🔥", userId: troll.id, to: null }]);
    for (const c of [a, x, visitor]) c.close();
  });

  test("a crowd throwing emojis is told in a few messages, and calm comes back", async () => {
    const people = await Promise.all(Array.from({ length: 12 }, () => makeUser())), g = await playing([people[0].id], 3, 5000);
    const hall = await Promise.all(people.map((p) => inHall(g.slug, p))), visitor = await inHall(g.slug);
    for (const h of hall) for (let i = 0; i < 20; i++) h.send({ t: "react", emoji: "🎉" }); // 240 at once
    await until(() => visitor.of("reacts")[1]);
    await sleep(700);
    const told = visitor.of("reacts"), all = told.flatMap((e) => e.list);
    expect(told.length).toBeLessThanOrEqual(5);
    expect(told[0].list.length).toBe(1); // the first one doesn't wait
    expect(Math.max(...told.map((e) => e.list.length))).toBeLessThanOrEqual(24);
    expect(all.length).toBeGreaterThan(20);
    // Everything is quiet again: the next one is alone and immediate.
    const at = Date.now();
    hall[0].send({ t: "react", emoji: "🍀" });
    const last = await until(() => visitor.of("reacts").find((e) => e.list[0].emoji === "🍀"));
    expect(last.list).toEqual([{ emoji: "🍀", userId: people[0].id, to: null }]);
    expect(last.at - at).toBeLessThan(150);
    for (const c of [...hall, visitor]) c.close();
  });

  test("whoever waits in the hall learns that the raffle was paused", async () => {
    const r = await makeRaffle({ kind: "BINGO", ticketPrice: 0, games: [], finale: null }), admin = await makeUser({ role: "ADMIN" });
    expect((await get(`/raffles/${r.slug}/bingo`)).body.meta).toMatchObject({ raffleStatus: "OPEN", blocked: false });
    expect((await post(`/admin/raffles/${r.id}/block`, { blocked: true, reason: "revisión" }, { as: admin })).status).toBe(200);
    expect((await get(`/raffles/${r.slug}/bingo`)).body.meta).toMatchObject({ raffleStatus: "OPEN", blocked: true });
  });

  test("the hall knows when the last ball came out, and the winning card only at the end", async () => {
    const ana = await makeUser(), luis = await makeUser();
    const g = await playing([ana.id, luis.id], 4, 2000), now = (await get(`/raffles/${g.slug}/bingo`)).body;
    expect(now.drawnBalls).toEqual(g.balls.slice(0, 4));
    expect(Math.abs(now.lastBallAt + STEP * 1000 - now.serverNow - now.nextBallInMs)).toBeLessThan(3);
    expect(now.winners).toBeUndefined();
    const over = await playing([ana.id, luis.id], 75, 1000), end = (await get(`/raffles/${over.slug}/bingo`)).body, best = over.cards.find((c) => c.done === over.last)!;
    expect(end.status).toBe("finished");
    expect(end.winners[0].card).toMatchObject({ seq: best.seq, B: best.cols.B });
    expect(end.winners[0].card.N[2]).toBeNull(); // the free centre
    const game = await db.bingoGame.findFirstOrThrow({ where: { raffleId: over.id } });
    expect(end.lastBallAt).toBe(game.endsAt!.getTime());
    expect(Date.parse((await get(`/raffles/${over.slug}/bingo/audit`)).body.raffle.startsAt)).toBe(game.startsAt.getTime());
  });

  test("an old message goes through today's filter before a replay shows it", async () => {
    const ana = await makeUser({ nickname: "Ana" }), g = await playing([ana.id], 75, 1000);
    await db.chatMessage.create({ data: { raffleId: g.id, userId: ana.id, nickname: "Ana", text: "Putos, amañado", ticketNumbers: [] } });
    expect((await get(`/raffles/${g.slug}/chat`)).body.messages.map((m: any) => m.text)).toEqual(["*****, amañado"]);
  });
});

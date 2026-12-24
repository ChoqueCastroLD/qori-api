import { beforeEach, describe, expect, test } from "bun:test";
import { call, db, get, HAS_DB, makeRaffle, makeUser, post, resetDb } from "./helpers";
import { memoBy } from "../src/lib/memo";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("shared answers", () => {
  test("whoever asks at the same time shares one computation, per key", async () => {
    let runs = 0;
    const f = memoBy(50, async (k) => { const n = ++runs; await sleep(5); return `${k}${n}`; });
    expect(await Promise.all([f("a"), f("a"), f("b"), f("a")])).toEqual(["a1", "a1", "b2", "a1"]);
    expect(await f("a")).toBe("a1");
    await sleep(60);
    expect(await f("a")).toBe("a3");
  });
  test("a change also disowns what was being computed when it happened", async () => {
    let value = "before";
    const f = memoBy(1000, async () => { const v = value; await sleep(20); return v; });
    const early = f("");
    value = "after";
    f.clear();
    expect(await f("")).toBe("after");
    expect(await early).toBe("before"); // who asked before gets what was true then
    expect(await f("")).toBe("after");
  });
  test("a failure isn't kept", async () => {
    let ok = false;
    const f = memoBy(1000, async () => { if (!ok) throw new Error("down"); return "up"; });
    await expect(f("")).rejects.toThrow("down");
    ok = true;
    expect(await f("")).toBe("up");
  });
});

describe.skipIf(!HAS_DB)("a crowd at the door", () => {
  beforeEach(resetDb);

  test("a hundred people asking at once cost one read of the raffle", async () => {
    const r = await makeRaffle();
    let reads = 0;
    const real = db.raffle.findUnique;
    (db.raffle as any).findUnique = (...a: any[]) => { reads++; return (real as any).apply(db.raffle, a); };
    try {
      const all = await Promise.all(Array.from({ length: 100 }, () => get(`/raffles/${r.slug}`)));
      expect(all.every((x) => x.status === 200 && x.body.slug === r.slug)).toBe(true);
      expect(reads).toBe(1);
    } finally { (db.raffle as any).findUnique = real; }
  });

  test("a sale is visible at once, everywhere", async () => {
    const r = await makeRaffle({ ticketPrice: 0 }), ana = await makeUser();
    expect((await get(`/raffles/${r.slug}`)).body.ticketsSold).toBe(0);
    expect((await get(`/raffles/${r.slug}/participants`)).body.count).toBe(0);
    expect((await post(`/raffles/${r.slug}/buy`, { quantity: 2 }, { as: ana })).status).toBe(200);
    expect((await get(`/raffles/${r.slug}`)).body.ticketsSold).toBe(2);
    expect((await get(`/raffles/${r.slug}/participants`)).body.count).toBe(1);
    expect((await get("/raffles/active")).body.raffles[0].ticketsSold).toBe(2);
  });

  test("a draft stays private even while an admin is looking at it", async () => {
    const r = await makeRaffle({ status: "DRAFT" }), admin = await makeUser({ role: "ADMIN" }), ana = await makeUser();
    const got = await Promise.all([get(`/raffles/${r.slug}`, { as: admin }), get(`/raffles/${r.slug}`), get(`/raffles/${r.slug}`, { as: ana }), get(`/raffles/${r.slug}`, { as: admin })]);
    expect(got.map((x) => x.status)).toEqual([200, 404, 404, 200]);
    for (const p of ["participants", "show", "chat"]) expect((await get(`/raffles/${r.slug}/${p}`, { as: admin })).status).toBe(404);
  });

  test("whoever comes in right after a message gets it, and not a deleted one", async () => {
    const r = await makeRaffle(), ana = await makeUser(), admin = await makeUser({ role: "ADMIN" });
    expect((await get(`/raffles/${r.slug}/chat`)).body.messages).toEqual([]);
    const { body } = await post(`/raffles/${r.slug}/chat`, { text: "hola" }, { as: ana });
    expect((await get(`/raffles/${r.slug}/chat`)).body.messages.map((m: any) => m.text)).toEqual(["hola"]);
    expect((await call("DELETE", `/admin/chat/${body.message.id}`, { as: admin })).status).toBe(200);
    expect((await get(`/raffles/${r.slug}/chat`)).body.messages).toEqual([]);
  });
});

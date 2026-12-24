import { describe, expect, test } from "bun:test";
import { generateShowV2, generateShowV3, finalistsV3, MAX_RING, type GameType, type Show } from "../src/show";
import { sha256Hex } from "../src/fair";
import { showDurationMs, stageMs } from "../src/lib/showTiming";

const GAMES: GameType[] = ["ROCKETS", "BOMBS", "ROULETTE"];
const digest = (n: number | string) => sha256Hex(`digest-${n}`);

/** Everything that must hold for a show to be playable from start to finish. */
function assertSound(show: Show, N: number, W: number) {
  const seen = new Set<number>();
  let alive = N;
  for (const st of show.stages) {
    expect(st.aliveBefore.length).toBe(alive);
    for (const id of st.eliminated) { expect(seen.has(id)).toBe(false); seen.add(id); expect(st.aliveBefore).toContain(id); }
    alive -= st.eliminated.length;
  }
  expect(show.winners.length).toBe(W);
  expect(new Set(show.winners).size).toBe(W);
  for (const w of show.winners) expect(seen.has(w)).toBe(false);
  expect(seen.size + show.winners.length).toBe(N); // everybody either wins or is seen falling
  const last = show.stages[show.stages.length - 1];
  expect(last.isFinale).toBe(true);
  if (N > W) expect(last.eliminated.length).toBeGreaterThan(0); // the final is never empty
}

describe("show v3", () => {
  test("works for every raffle size and prize count", async () => {
    for (const N of [1, 2, 3, 4, 5, 7, 10, 11, 16, 19, 20, 24, 50, 92, 300, 1500]) {
      for (const W of [1, 2, 3, 10, 25]) {
        const winners = Math.min(W, N);
        assertSound(generateShowV3({ digest: await digest(`${N}/${W}`), ticketCount: N, winnersCount: W, games: GAMES, finale: "ROULETTE" }), N, winners);
      }
    }
  });

  test("the roulette final always carries its shot script and its bangs match who falls", async () => {
    for (const N of [2, 3, 7, 16, 60]) {
      const show = generateShowV3({ digest: await digest(N), ticketCount: N, winnersCount: 1, games: GAMES, finale: "ROULETTE" });
      const fin = show.stages[show.stages.length - 1];
      expect(fin.game).toBe("ROULETTE");
      const shots = fin.data.shots as { hit: boolean; aimed: number }[];
      expect(shots.filter((s) => s.hit).map((s) => s.aimed)).toEqual(fin.eliminated);
    }
  });

  test("the ring never holds more finalists than it can show", async () => {
    const show = generateShowV3({ digest: await digest("many"), ticketCount: 500, winnersCount: 40, games: GAMES, finale: "ROULETTE" });
    const fin = show.stages[show.stages.length - 1];
    expect(finalistsV3(500, 40)).toBeGreaterThan(MAX_RING);
    expect(fin.game).toBe("ROCKETS");
    assertSound(show, 500, 40);
  });

  test("whatever games an admin picks, the revolver only appears in the final and never crowded", async () => {
    const sets: [GameType[], GameType][] = [
      [["ROULETTE"], "ROULETTE"], [["ROCKETS"], "ROCKETS"], [["BOMBS"], "BOMBS"], [["ROCKETS", "ROULETTE"], "ROCKETS"],
      [["BOMBS", "ROULETTE"], "BOMBS"], [["ROCKETS", "BOMBS", "ROULETTE"], "BOMBS"], [["ELIMINATION", "SQUID"], "SQUID"],
    ];
    for (const [games, finale] of sets) for (const N of [2, 9, 30, 400]) for (const W of [1, 6]) {
      const show = generateShowV3({ digest: await digest(`${games}/${N}`), ticketCount: N, winnersCount: W, games, finale });
      assertSound(show, N, Math.min(W, N));
      for (const st of show.stages) if (st.game === "ROULETTE") { expect(st.isFinale).toBe(true); expect(st.aliveBefore.length).toBeLessThanOrEqual(MAX_RING); }
    }
  });

  test("is deterministic and depends on the digest", async () => {
    const o = { ticketCount: 80, winnersCount: 3, games: GAMES, finale: "ROULETTE" as GameType };
    const a = generateShowV3({ ...o, digest: await digest("x") });
    expect(generateShowV3({ ...o, digest: await digest("x") })).toEqual(a);
    expect(generateShowV3({ ...o, digest: await digest("y") }).winners).not.toEqual(a.winners);
  });

  test("every ticket has the same chance, and so does every finishing place", async () => {
    const N = 12, RUNS = 9000;
    const wins = new Array(N).fill(0), first = new Array(N).fill(0);
    for (let i = 0; i < RUNS; i++) {
      const s = generateShowV3({ digest: await digest(`fair-${i}`), ticketCount: N, winnersCount: 3, games: GAMES, finale: "ROULETTE" });
      s.winners.forEach((w) => wins[w]++);
      first[s.winners[0]]++;
    }
    // chi-square, 11 degrees of freedom: 31.3 is the 0.1% critical value
    const chi = (obs: number[], exp: number) => obs.reduce((acc, o) => acc + (o - exp) ** 2 / exp, 0);
    expect(chi(wins, (RUNS * 3) / N)).toBeLessThan(31.3);
    expect(chi(first, RUNS / N)).toBeLessThan(31.3);
  }, 60_000);

  test("past draws are untouched: v2 still yields its original result", async () => {
    // Frozen from a v2 run before v3 existed. If this changes, old raffles stop verifying.
    const s = generateShowV2({ digest: "a3f1c9e2b47d80516e2c9f0a1b3d5e7f90a2c4b6d8e0f1234567890abcdef1234", ticketCount: 50, winnersCount: 1, games: GAMES, finale: "ROULETTE" });
    expect(s.winners).toMatchSnapshot();
    expect(s.stages.map((x) => [x.game, x.eliminated.length])).toEqual([["ROCKETS", 20], ["BOMBS", 20], ["ROULETTE", 9]]);
  });
});

describe("show timing", () => {
  test("a show lasts a sensible time at any size", async () => {
    for (const N of [2, 7, 16, 50, 300, 1500]) {
      const s = generateShowV3({ digest: await digest(N), ticketCount: N, winnersCount: 1, games: GAMES, finale: "ROULETTE" });
      const secs = showDurationMs(s) / 1000;
      expect(secs).toBeGreaterThan(10);
      expect(secs).toBeLessThan(8 * 60);
      expect(s.stages.every((st) => stageMs(st) > 0)).toBe(true);
    }
  });
});

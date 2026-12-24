// Server-side verification endpoints, for people who prefer an API. The site's
// own verifier doesn't use them: it recomputes everything in the visitor's
// browser, which is the whole point.
import { Elysia, t } from "elysia";
import { hmacSha256Hex, sha256Hex, verifyDraw } from "../fair";
import { generateShowFor, type GameType } from "../show";
import { clientIp } from "../lib/net";
import { limited, LIMITS } from "../lib/rateLimit";

const GAMES = ["ELIMINATION", "DIGIT_REVEAL", "BOMBS", "SQUID", "HORSE_RACE", "ICE_FLOOR", "MUSICAL_CHAIRS", "ROCKETS", "ROULETTE"] as const;

export const verify = new Elysia({ name: "verify" })
  .post("/verify", async ({ body, set, headers }) => {
    if (limited(`verify:${clientIp(headers)}`, LIMITS.verifyPerIp)) { set.status = 429; return { error: "too_many_requests" }; }
    return verifyDraw(body);
  }, {
    body: t.Object({
      serverSeed: t.String({ maxLength: 200 }),
      commitment: t.String({ maxLength: 200 }),
      publicEntropy: t.String({ maxLength: 500 }),
      // Bounded: the work grows with ticketCount.
      ticketCount: t.Integer({ minimum: 1, maximum: 100_000 }),
      claimedWinnerIndex: t.Integer({ minimum: 0 }),
    }),
  })
  .post("/verify-show", async ({ body, set, headers }) => {
    if (limited(`verify:${clientIp(headers)}`, LIMITS.verifyPerIp)) { set.status = 429; return { error: "too_many_requests" }; }
    const commitmentOk = (await sha256Hex(body.serverSeed)) === body.commitment;
    const digest = await hmacSha256Hex(body.serverSeed, body.publicEntropy);
    // Same algorithm version the raffle was drawn with, so historical draws
    // always re-verify against the exact show they produced.
    const show = generateShowFor(body.showVersion, {
      digest,
      ticketCount: body.ticketCount,
      winnersCount: body.winnersCount,
      games: body.games as GameType[],
      finale: (body.finale as GameType) ?? null,
    });
    return {
      ok: commitmentOk, commitmentOk, digest,
      ticketCount: body.ticketCount, winnersCount: body.winnersCount,
      // Canonical 0-based indices into the participant list ordered by number.
      winners: show.winners, stages: show.stages,
    };
  }, {
    body: t.Object({
      serverSeed: t.String({ maxLength: 200 }),
      commitment: t.String({ maxLength: 200 }),
      publicEntropy: t.String({ maxLength: 500 }),
      // Beyond this it's a lot of CPU for a public endpoint; the site's verifier
      // has no such limit, because it runs in the visitor's browser.
      ticketCount: t.Integer({ minimum: 1, maximum: 5_000 }),
      winnersCount: t.Integer({ minimum: 1, maximum: 100 }),
      games: t.Array(t.Union(GAMES.map((g) => t.Literal(g))), { maxItems: 20 }),
      finale: t.Optional(t.Nullable(t.String({ maxLength: 40 }))),
      showVersion: t.Optional(t.Integer({ minimum: 1, maximum: 3 })),
    }),
  });

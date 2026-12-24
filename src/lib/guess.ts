// "¿Qué letra sale?": while they wait for the next ball, everybody in the hall
// can guess its letter. Only for fun: no lingotes in, no prize out, and nothing
// to do with the draw, whose balls were all decided before it started. That's
// also why it lives in memory: a deploy in the middle just forgets the ranking.
import { bingoSnapshot, timelineOf } from "./bingoLive";
import { COLUMNS, letterOf, type Column } from "./bingo";
import { publishGuessed, publishGuesses } from "./liveRaffles";

export interface Guesser { /** The account or, signed out, the connection. */ key: string; userId: string | null; name: string | null; }
interface Score { name: string; hits: number; streak: number; at: number; }
interface Table {
  startsAt: number; // which game: a raffle is drawn once, a rehearsal can be repeated
  ball: number; // the one being guessed, from 1
  votes: Map<string, { who: Guesser; letter: Column }>;
  scores: Map<string, Score>;
  telling: boolean;
}
export type Votes = Record<Column, number>;
export interface TopGuesser { userId: string; nickname: string; hits: number; }

/** When the page shows the letter, in ms after the ball comes out. MIRROR of the
 * site's bingo/clock.ts: before that, saying who got it right would spoil it. */
const REVEAL = { letter: 1350, end: 5300 };
const letterShows = (gapMs: number) => REVEAL.letter * Math.min(1, (gapMs * 0.78) / REVEAL.end);
/** Too late to choose: the answer could arrive after the ball. */
const CLOSES_MS = 200;
const TELL_EVERY_MS = 400;
const KEEP_MS = 15 * 60_000;

const tables = new Map<string, Table>();
const zero = (): Votes => ({ B: 0, I: 0, N: 0, G: 0, O: 0 });
const tally = (t: Table): Votes => { const v = zero(); for (const { letter } of t.votes.values()) v[letter]++; return v; };
const topOf = (t: Table): TopGuesser[] =>
  [...t.scores].filter(([, s]) => s.hits > 0).sort(([, a], [, b]) => b.hits - a.hits || a.at - b.at).slice(0, 5).map(([userId, s]) => ({ userId, nickname: s.name, hits: s.hits }));

/** Choose (or change one's mind) for the next ball. False when it's too late. */
export async function castGuess(slug: string, who: Guesser, letter: Column, now = Date.now()): Promise<boolean> {
  const snap = await bingoSnapshot(slug);
  if (!snap?.game) return false;
  const time = timelineOf(snap, now), startsAt = snap.game.startsAt.getTime(), ball = time.revealed + 1;
  if (time.status !== "drawing" || time.nextBallInMs < CLOSES_MS) return false;
  let t = tables.get(slug);
  if (!t || t.startsAt !== startsAt) tables.set(slug, (t = { startsAt, ball: 0, votes: new Map(), scores: new Map(), telling: false }));
  if (t.ball !== ball) {
    t.ball = ball; t.votes = new Map();
    const answer = letterOf(snap.game.ballOrder[ball - 1]), votes = t.votes, table = t;
    setTimeout(() => settle(slug, table, ball, votes, answer), time.nextBallInMs + letterShows(snap.game.intervalSec * 1000) + 60).unref?.();
  }
  t.votes.set(who.key, { who, letter });
  tell(slug, t);
  return true;
}

/** Votes come in bursts: told a couple of times per second at most. */
function tell(slug: string, t: Table): void {
  if (t.telling) return;
  t.telling = true;
  setTimeout(() => { t.telling = false; publishGuesses(slug, { ball: t.ball, votes: tally(t) }); }, TELL_EVERY_MS).unref?.();
}

function settle(slug: string, t: Table, ball: number, votes: Table["votes"], answer: Column): void {
  if (tables.get(slug) !== t) return;
  const users: string[] = [];
  let right = 0;
  for (const { who, letter } of votes.values()) {
    const ok = letter === answer;
    if (ok) right++;
    if (!who.userId) continue;
    const s = t.scores.get(who.userId) ?? { name: "", hits: 0, streak: 0, at: 0 };
    s.name = who.name ?? "Jugador";
    if (ok) { s.hits++; s.streak++; s.at = Date.now(); users.push(who.userId); } else s.streak = 0;
    t.scores.set(who.userId, s);
  }
  publishGuessed(slug, { ball, right, total: votes.size, users: users.slice(0, 80), top: topOf(t) });
  setTimeout(() => { if (tables.get(slug) === t && t.ball === ball) tables.delete(slug); }, KEEP_MS).unref?.();
}

/** For whoever comes in (or back) in the middle of a game. */
export function guessState(slug: string, startsAt: Date, nextBall: number, userId: string | null) {
  const t = tables.get(slug), on = t?.startsAt === startsAt.getTime() ? t : undefined, current = on?.ball === nextBall, mine = userId ? on?.scores.get(userId) : undefined;
  return {
    ball: nextBall, votes: on && current ? tally(on) : zero(), top: on ? topOf(on) : [],
    me: userId ? { letter: (current && on?.votes.get(userId)?.letter) || null, hits: mine?.hits ?? 0, streak: mine?.streak ?? 0 } : null,
  };
}
export const isLetter = (x: unknown): x is Column => COLUMNS.includes(x as Column);

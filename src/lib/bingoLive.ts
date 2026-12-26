// Live state of a bingo, computed once and shared by everybody watching.
//
// Every viewer polls this. Reading all the cards from the database and marking
// them again for each viewer doesn't scale, so the work is split:
//   - a snapshot of the raffle and its cards, cached (briefly while selling;
//     for as long as anyone watches once the cards are sealed);
//   - the public state after N balls, memoized per ball;
//   - the caller's own cards and prize, added on top.
import type { BingoGame, Raffle } from "@prisma/client";
import { db } from "../db";
import { suertudoSet } from "./suertudo";
import { looksOf, type Look } from "./looks";
import { colsToCard, letterOf, type BingoCard, type BingoCols, type Column } from "./bingo";
import { bingoInterval } from "./draw";

export interface CardRow { id: string; seq: number; ownerId: string; cols: BingoCols; }
interface Owner { id: string; nickname: string | null; username: string | null; avatarUrl: string | null; }
export interface PublicBingoWinner {
  userId: string | null; nickname: string; username: string | null; avatarUrl: string | null;
  shareUsd: number; cards: number; message: string | null; look?: Look;
  /** The card that won. */
  card: ({ seq: number } & BingoCard) | null;
}

interface Snapshot {
  at: number;
  sealed: boolean; // cards can't change any more: safe to keep
  raffle: Raffle;
  game: BingoGame | null;
  cards: CardRow[];
  owners: Map<string, Owner>;
  lucky: Set<string>;
  looks: Map<string, Look>;
  cardsPerNumber: Record<number, number>;
  winners: PublicBingoWinner[];
  /** Ball at which each number comes out (index in the order), or -1. */
  drawIndex: Int16Array;
  states: Map<number, PublicProgress>;
}

export interface PublicProgress {
  participants: { userId: string; nickname: string; username: string | null; avatarUrl: string | null; suertudo: boolean; look?: Look; bestLetters: Column[]; marks: number; cards: number }[];
  lettersDone: Record<Column, number>;
}

const OPEN_TTL_MS = 1500;
const SEALED_TTL_MS = 60_000;
const cache = new Map<string, Snapshot>();
const loading = new Map<string, Promise<Snapshot | null>>();

export const allNumbers = (c: BingoCols): number[] => [...c.B, ...c.I, ...c.N, ...c.G, ...c.O];

export function countPerNumber(cards: { cols: BingoCols }[]): Record<number, number> {
  const per: Record<number, number> = {};
  for (let n = 1; n <= 75; n++) per[n] = 0;
  for (const c of cards) for (const n of allNumbers(c.cols)) per[n]++;
  return per;
}

async function load(slug: string): Promise<Snapshot | null> {
  const raffle = await db.raffle.findUnique({ where: { slug }, include: { bingoGame: true } });
  if (!raffle || raffle.kind !== "BINGO") return null;
  const rows = await db.bingoCard.findMany({
    where: { raffleId: raffle.id }, orderBy: { seq: "asc" },
    select: { id: true, seq: true, ownerId: true, cols: true },
  });
  const cards = rows.map((c) => ({ ...c, cols: c.cols as unknown as BingoCols }));
  const ids = [...new Set(cards.map((c) => c.ownerId))];
  const [users, lucky, looks, wins] = await Promise.all([
    db.user.findMany({ where: { id: { in: ids } }, select: { id: true, nickname: true, username: true, avatarUrl: true } }),
    suertudoSet(ids),
    looksOf(ids),
    raffle.status === "DRAWN"
      ? db.bingoWin.findMany({
          where: { raffleId: raffle.id }, orderBy: { position: "asc" },
          select: { id: true, userId: true, shareUsd: true, user: { select: { nickname: true, username: true, avatarUrl: true } }, card: { select: { comment: true, seq: true, cols: true } } },
        })
      : [],
  ]);
  // One entry per winner even if they won with several cards.
  const grouped = new Map<string, PublicBingoWinner & { cents: number }>();
  for (const w of wins) {
    const key = w.userId ?? `anon:${w.id}`;
    const note = w.card?.comment?.trim() || null;
    const prev = grouped.get(key);
    if (prev) { prev.cents += w.shareUsd; prev.message ??= note; continue; }
    grouped.set(key, {
      userId: w.userId, nickname: w.user?.nickname ?? w.user?.username ?? "Ganador", username: w.user?.username ?? null,
      avatarUrl: w.user?.avatarUrl ?? null, cents: w.shareUsd, shareUsd: 0,
      cards: w.userId ? cards.filter((c) => c.ownerId === w.userId).length : 1, message: note,
      card: w.card ? { seq: w.card.seq, ...colsToCard(w.card.cols as unknown as BingoCols) } : null,
    });
  }
  const { bingoGame, ...rest } = raffle;
  const drawIndex = new Int16Array(76).fill(-1);
  bingoGame?.ballOrder.forEach((n, i) => { drawIndex[n] = i; });
  return {
    at: Date.now(),
    sealed: raffle.status === "DRAWN" || raffle.status === "CANCELLED",
    raffle: rest,
    game: bingoGame,
    cards,
    owners: new Map(users.map((u) => [u.id, u])),
    lucky,
    looks,
    cardsPerNumber: countPerNumber(cards),
    winners: [...grouped.values()].map(({ cents, ...w }) => ({ ...w, shareUsd: cents / 100, look: looks.get(w.userId ?? "") })),
    drawIndex,
    states: new Map(),
  };
}

/** Shared snapshot of a bingo; concurrent viewers wait for the same load. */
export async function bingoSnapshot(slug: string): Promise<Snapshot | null> {
  const hit = cache.get(slug);
  if (hit && Date.now() - hit.at < (hit.sealed ? SEALED_TTL_MS : OPEN_TTL_MS)) return hit;
  const pending = loading.get(slug);
  if (pending) return pending;
  const p = load(slug).then((s) => {
    if (s) cache.set(slug, s); else cache.delete(slug);
    if (cache.size > 200) for (const [k, v] of cache) if (Date.now() - v.at > SEALED_TTL_MS) cache.delete(k);
    return s;
  }).finally(() => loading.delete(slug));
  loading.set(slug, p);
  return p;
}

export function bustBingo(slug: string): void { cache.delete(slug); }

export interface Timeline {
  status: "waiting" | "drawing" | "finished";
  revealed: number; // balls out so far
  total: number; // balls until someone wins
  nextBallInMs: number;
  /** When the last ball came out; before the first one, when the game started. */
  lastBallAt: number;
}

/** Where the reveal is right now. The draw stops at the winning ball. */
export function timelineOf(snap: Pick<Snapshot, "game" | "raffle">, now = Date.now()): Timeline {
  const g = snap.game;
  if (!g) return { status: snap.raffle.status === "DRAWN" ? "finished" : "waiting", revealed: 0, total: 0, nextBallInMs: 0, lastBallAt: 0 };
  const step = g.intervalSec * 1000;
  const total = g.endsAt
    ? Math.min(g.ballOrder.length, Math.max(1, Math.round((g.endsAt.getTime() - g.startsAt.getTime()) / step)))
    : g.ballOrder.length;
  const elapsed = now - g.startsAt.getTime();
  const revealed = Math.max(0, Math.min(Math.floor(elapsed / step), total));
  const finished = revealed >= total;
  return { status: finished ? "finished" : "drawing", revealed, total, nextBallInMs: finished ? 0 : step - (((elapsed % step) + step) % step), lastBallAt: g.startsAt.getTime() + revealed * step };
}

const LETTERS: Column[] = ["B", "I", "N", "G", "O"];

/** Everyone's best card after `revealed` balls (memoized: same for all). */
export function progressAt(snap: Snapshot, revealed: number): PublicProgress {
  const memo = snap.states.get(revealed);
  if (memo) return memo;
  const out = (n: number) => { const i = snap.drawIndex[n]; return i >= 0 && i < revealed; };
  const lettersDone: Record<Column, number> = { B: 0, I: 0, N: 0, G: 0, O: 0 };
  const best = new Map<string, { marks: number; letters: Column[]; cards: number }>();
  for (const c of snap.cards) {
    let marks = 1; // the free centre
    const letters: Column[] = [];
    for (const L of LETTERS) {
      let full = true;
      for (const n of c.cols[L]) { if (out(n)) marks++; else full = false; }
      if (full) { letters.push(L); lettersDone[L]++; }
    }
    const cur = best.get(c.ownerId);
    if (!cur) best.set(c.ownerId, { marks, letters, cards: 1 });
    else { cur.cards++; if (marks > cur.marks) { cur.marks = marks; cur.letters = letters; } }
  }
  const participants = [...best].map(([id, b]) => {
    const o = snap.owners.get(id);
    return {
      userId: id, nickname: o?.nickname ?? o?.username ?? "Jugador", username: o?.username ?? null, avatarUrl: o?.avatarUrl ?? null,
      suertudo: snap.lucky.has(id), look: snap.looks.get(id), bestLetters: b.letters, marks: b.marks, cards: b.cards,
    };
  }).sort((a, b) => b.marks - a.marks);
  const state = { participants, lettersDone };
  if (snap.states.size > 80) snap.states.clear();
  snap.states.set(revealed, state);
  return state;
}

export function ballsOut(snap: Snapshot, revealed: number): number[] {
  return snap.game ? snap.game.ballOrder.slice(0, revealed) : [];
}

export const ballOf = (n: number) => ({ letter: letterOf(n), number: n });

export const intervalOf = (snap: Pick<Snapshot, "game" | "raffle">): number => snap.game?.intervalSec ?? bingoInterval(snap.raffle.bingoIntervalSec);

// What the public gets to see of a raffle, and WHEN.
//
// The result exists the instant a raffle is drawn, but it is told as a live
// show (or ball by ball in a bingo) over the next minutes. Until that reveal
// ends, the raffle reads as "DRAWING" everywhere and neither the winners nor
// the seed that would let someone compute them are published.
import type { Prisma } from "@prisma/client";
import { timeOfRound } from "./drand";
import type { Look } from "./looks";

const FALLBACK_SHOW_MS = 8 * 60_000; // shows drawn before endsAt was stored

/** Relations every public view needs, with only the columns it uses. */
export const PUBLIC_USER = { id: true, nickname: true, username: true, avatarUrl: true } as const;
export const RAFFLE_INCLUDE = {
  _count: { select: { tickets: true, bingoCards: true } },
  winners: { select: { position: true, name: true, ticket: { select: { number: true } }, user: { select: PUBLIC_USER } }, orderBy: { position: "asc" } },
  bingoWins: { select: { id: true, position: true, userId: true, shareUsd: true, user: { select: PUBLIC_USER } }, orderBy: { position: "asc" } },
  bingoGame: { select: { startsAt: true, endsAt: true, intervalSec: true } },
  show: { select: { startsAt: true, endsAt: true } },
} satisfies Prisma.RaffleInclude;

export type PublicRaffleRow = Prisma.RaffleGetPayload<{ include: typeof RAFFLE_INCLUDE }>;

type RevealInfo = {
  kind: string; status: string; drawnAt: Date | null; legacy: boolean;
  bingoGame?: { endsAt: Date | null } | null;
  show?: { startsAt: Date; endsAt: Date | null } | null;
};

/** When the result stops being a spoiler. Null when there is no reveal. */
export function revealEndsAt(r: RevealInfo): Date | null {
  if (r.legacy || r.status !== "DRAWN") return null;
  if (r.kind === "BINGO") return r.bingoGame?.endsAt ?? null;
  if (!r.show) return null;
  return r.show.endsAt ?? new Date(r.show.startsAt.getTime() + FALLBACK_SHOW_MS);
}

/** Drawn, but the show is still telling the story. */
export function isRevealing(r: RevealInfo, now = Date.now()): boolean {
  const end = revealEndsAt(r);
  return !!end && now < end.getTime();
}

export function publicStatus(r: RevealInfo, now = Date.now()): string {
  return isRevealing(r, now) ? "DRAWING" : r.status;
}

export interface PublicWinner {
  position: number;
  ticketNumber: number | null;
  userId: string | null;
  nickname: string | null;
  username: string | null;
  avatarUrl: string | null;
  shareUsd?: number;
  cards?: number;
  suertudo?: boolean;
  look?: Look;
}

/** Winners of either kind, in one shape. A player who won a bingo with several
 * cards appears once, with the combined share. */
export function publicWinners(r: PublicRaffleRow): PublicWinner[] {
  if (r.kind !== "BINGO") {
    return r.winners.map((w) => ({
      position: w.position,
      ticketNumber: w.ticket.number,
      userId: w.user?.id ?? null,
      nickname: w.user?.nickname ?? w.name ?? null,
      username: w.user?.username ?? null,
      avatarUrl: w.user?.avatarUrl ?? null,
    }));
  }
  const byUser = new Map<string, PublicWinner & { cents: number }>();
  for (const w of r.bingoWins) {
    const key = w.userId ?? `anon:${w.id}`;
    const prev = byUser.get(key);
    if (prev) { prev.cents += w.shareUsd; prev.cards! += 1; continue; }
    byUser.set(key, {
      position: w.position, ticketNumber: null, userId: w.user?.id ?? null,
      nickname: w.user?.nickname ?? w.user?.username ?? null, username: w.user?.username ?? null,
      avatarUrl: w.user?.avatarUrl ?? null, cents: w.shareUsd, cards: 1,
    });
  }
  return [...byUser.values()]
    .sort((a, b) => a.position - b.position)
    .map(({ cents, ...w }, i) => ({ ...w, position: i + 1, shareUsd: cents / 100 }));
}

/** Public-safe view: never leaks an unrevealed seed or an untold result. */
export function publicRaffle(r: PublicRaffleRow, now = Date.now()) {
  const revealing = isRevealing(r, now);
  const revealed = r.status === "DRAWN" && !revealing;
  const round = r.drandRound != null ? Number(r.drandRound) : null;
  return {
    id: r.id,
    slug: r.slug,
    kind: r.kind,
    title: r.title,
    description: r.description,
    images: r.images,
    prizeValue: r.prizeValue,
    ticketPrice: r.ticketPrice,
    totalTickets: r.totalTickets,
    minTickets: r.minTickets,
    maxTicketsPerUser: r.maxTicketsPerUser,
    winnersCount: r.winnersCount,
    paidOnly: r.paidOnly,
    games: r.games,
    finale: r.finale,
    status: publicStatus(r, now),
    legacy: r.legacy,
    opensAt: r.opensAt,
    closesAt: r.closesAt,
    drawnAt: revealing ? null : r.drawnAt,
    extensionCount: r.extensionCount,
    extensions: r.extensions ?? [],
    changeLog: r.changeLog ?? [],
    blocked: r.blocked,
    blockReason: r.blocked ? r.blockReason : null,
    ticketsSold: r.kind === "BINGO" ? r._count.bingoCards : r._count.tickets,
    bingoIntervalSec: r.bingoIntervalSec,
    // The live window: the site uses it to send people in and to avoid spoilers.
    live: r.kind === "BINGO"
      ? r.bingoGame ? { startsAt: r.bingoGame.startsAt, endsAt: r.bingoGame.endsAt } : null
      : r.show ? { startsAt: r.show.startsAt, endsAt: revealEndsAt(r) } : null,
    fairness: {
      version: r.fairVersion ?? 1,
      showVersion: r.showVersion ?? 1,
      commitment: r.commitment,
      entropySource: r.entropySource,
      frozenAt: r.frozenAt,
      ticketsRoot: r.ticketsRoot,
      drandRound: round != null ? String(round) : null,
      drandRoundAt: round != null ? new Date(timeOfRound(round)) : null,
      drandValue: revealed ? r.drandValue : null,
      serverSeed: revealed ? r.serverSeed : null,
      drawDigest: revealed ? r.drawDigest : null,
    },
    winners: revealed ? publicWinners(r) : [],
  };
}

export type PublicRaffle = ReturnType<typeof publicRaffle>;

/** The few fields the site-wide widgets need (they poll, so keep it tiny). */
export function liteRaffle(r: PublicRaffle) {
  return {
    slug: r.slug, title: r.title, kind: r.kind, status: r.status, blocked: r.blocked,
    closesAt: r.closesAt, opensAt: r.opensAt, live: r.live, image: r.images[0] ?? null,
    ticketPrice: r.ticketPrice, totalTickets: r.totalTickets, ticketsSold: r.ticketsSold,
    prizeValue: r.prizeValue, paidOnly: r.paidOnly,
  };
}

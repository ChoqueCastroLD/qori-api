// Tiny shared cache for the public raffles list (GET /raffles). Kept in its own
// module so any mutation (a sale, an admin edit, a draw) can bust it.
import type { PublicRaffle } from "./raffleView";

export const RAFFLES_TTL_MS = 5000;

let cache: { at: number; data: PublicRaffle[] } | null = null;

export function getRafflesCache(): PublicRaffle[] | null {
  return cache && Date.now() - cache.at < RAFFLES_TTL_MS ? cache.data : null;
}
export function setRafflesCache(data: PublicRaffle[]): void {
  cache = { at: Date.now(), data };
}
export function bustRafflesCache(): void {
  cache = null;
}

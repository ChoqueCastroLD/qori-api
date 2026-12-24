// When a draw starts, everybody watching asks for the same raffle in the same
// second. What is public and equal for all is computed once and shared, and any
// change (a sale, an admin edit, a draw) forgets all of it at once.
import { memoBy } from "./memo";

const caches: { clear(): void }[] = [];

/** A shared answer derived from the raffles, by slug. Never put in it anything
 * that depends on who is asking. */
export function raffleCache<T>(ttlMs: number, fn: (slug: string) => Promise<T>) {
  const cache = memoBy(ttlMs, fn);
  caches.push(cache);
  return cache;
}

export function bustRafflesCache(): void {
  for (const c of caches) c.clear();
}

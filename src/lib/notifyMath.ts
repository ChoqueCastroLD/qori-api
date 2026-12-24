import type { Show } from "../show";

/**
 * For each owner without a winning ticket: how many places from winning their
 * best ticket fell (1 = the very last one out). Pure, so it can be tested.
 */
export function splitOwners(
  show: Pick<Show, "stages" | "winners"> | undefined,
  tickets: { ownerId: string | null; owner: { email: string } | null }[],
): { ownerId: string; email: string; places: number }[] {
  if (!show?.stages) return [];
  const winners = new Set(show.winners ?? []);
  const winnerOwners = new Set([...winners].map((i) => tickets[i]?.ownerId).filter(Boolean));
  const order = show.stages.flatMap((s) => s.eliminated ?? []);
  const placeOf = new Map(order.map((idx, i) => [idx, order.length - i]));
  const best = new Map<string, { ownerId: string; email: string; places: number }>();
  tickets.forEach((t, idx) => {
    const places = placeOf.get(idx);
    if (!t.ownerId || !t.owner?.email || places === undefined || winnerOwners.has(t.ownerId)) return;
    const cur = best.get(t.ownerId);
    if (!cur || places < cur.places) best.set(t.ownerId, { ownerId: t.ownerId, email: t.owner.email, places });
  });
  return [...best.values()];
}

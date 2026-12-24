// Live USD exchange rates (cached). Used only for an indicative "aprox S/ X"
// shown next to the real USD price. Source: open.er-api.com (free, no key).
import { memo } from "./memo";
import { fetchWithTimeout } from "./net";

const FRESH_MS = 12 * 60 * 60 * 1000;
let last: { rates: Record<string, number>; at: number } | null = null;

/** Ask the provider at most once every five minutes, whether it answers or not:
 * every page asks us for this, and none of them can wait for a slow provider. */
const refresh = memo(5 * 60_000, async () => {
  try {
    const res = await fetchWithTimeout("https://open.er-api.com/v6/latest/USD", {}, 5000);
    const d = (await res.json()) as { result?: string; rates?: Record<string, number> };
    if (d.result === "success" && d.rates) last = { rates: d.rates, at: Date.now() };
  } catch (e) {
    console.warn("tipo de cambio:", (e as Error).message);
  }
});

export async function getRates(): Promise<{ base: string; rates: Record<string, number>; updatedAt: string | null }> {
  if (!last) await refresh();
  else if (Date.now() - last.at > FRESH_MS) void refresh(); // yesterday's rate is fine meanwhile
  return { base: "USD", rates: last?.rates ?? {}, updatedAt: last ? new Date(last.at).toISOString() : null };
}

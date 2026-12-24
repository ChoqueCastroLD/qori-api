// In-memory sliding-window rate limiter. One backend instance, so a Map is
// enough; it resets on deploy, which is fine for abuse protection.

interface Window { hits: number[]; }
const buckets = new Map<string, Window>();
let lastSweep = Date.now();

function sweep(now: number, maxAgeMs: number) {
  if (now - lastSweep < 60_000 && buckets.size < 20_000) return;
  lastSweep = now;
  for (const [k, w] of buckets) if (!w.hits.length || now - w.hits[w.hits.length - 1] > maxAgeMs) buckets.delete(k);
}

export interface Limit { max: number; windowMs: number; }

/** Count one hit against `key`. Returns true when the caller is over the limit. */
export function limited(key: string, limit: Limit): boolean {
  const now = Date.now();
  sweep(now, 60 * 60_000);
  const w = buckets.get(key) ?? { hits: [] };
  w.hits = w.hits.filter((t) => now - t < limit.windowMs);
  if (w.hits.length >= limit.max) { buckets.set(key, w); return true; }
  w.hits.push(now);
  buckets.set(key, w);
  return false;
}

/** Whether `key` is currently over the limit, without counting a hit. */
export function isLimited(key: string, limit: Limit): boolean {
  const w = buckets.get(key);
  if (!w) return false;
  const now = Date.now();
  return w.hits.filter((t) => now - t < limit.windowMs).length >= limit.max;
}

export function resetLimit(key: string): void { buckets.delete(key); }

/** Test helper. */
export function clearLimits(): void { buckets.clear(); }

const MIN = 60_000;
// Per-IP limits are generous on purpose: in LatAm many people share one mobile
// carrier address, so a tight limit would lock out real users.
export const LIMITS = {
  loginPerAccountIp: { max: 8, windowMs: 15 * MIN },
  loginPerIp: { max: 60, windowMs: 15 * MIN },
  loginPerAccount: { max: 40, windowMs: 15 * MIN },
  codePerEmail: { max: 5, windowMs: 60 * MIN },
  codePerIp: { max: 25, windowMs: 60 * MIN },
  codeGuessPerIp: { max: 40, windowMs: 60 * MIN },
  forgotPerIp: { max: 15, windowMs: 60 * MIN },
  registerPerIp: { max: 12, windowMs: 60 * MIN },
  buyPerUser: { max: 20, windowMs: MIN },
  topupPerUser: { max: 12, windowMs: 10 * MIN },
  uploadPerUser: { max: 15, windowMs: 60 * MIN },
  chatPerUser: { max: 20, windowMs: MIN },
  reactPerUser: { max: 30, windowMs: 10_000 },
  guessPerUser: { max: 15, windowMs: 10_000 },
  editPerUser: { max: 60, windowMs: MIN },
  lookupPerIp: { max: 40, windowMs: MIN },
  verifyPerIp: { max: 40, windowMs: MIN },
  visitPerIp: { max: 40, windowMs: 60 * MIN },
  pushPerIp: { max: 20, windowMs: 60 * MIN },
} satisfies Record<string, Limit>;

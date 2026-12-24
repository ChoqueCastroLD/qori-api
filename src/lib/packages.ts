// Recharge packages. 1 USD = 10 lingotes, always. Bonuses are time-boxed
// promotions, uniform for everyone and computed only here.
export const LINGOTES_PER_USD = 10;

/** Amounts on sale, in USD cents. */
export const PACKAGES = [100, 500, 1000, 2000, 5000, 10000, 50000] as const;

const BONUS_CURVE: Record<number, number> = { 1000: 0.05, 2000: 0.08, 5000: 0.11, 10000: 0.14, 50000: 0.17 };
const PROMO_2X_END = Date.parse(process.env.PROMO_2X_END ?? "2026-09-05T04:59:59Z");
const CURVE_END = Date.parse(process.env.PROMO_CURVE_END ?? "2026-09-25T04:59:59Z");

export interface Package { base: number; bonus: number; total: number; }

export function packageFor(amountUsd: number, now = Date.now()): Package | null {
  if (!(PACKAGES as readonly number[]).includes(amountUsd)) return null;
  const base = Math.round((amountUsd / 100) * LINGOTES_PER_USD);
  const bonus = now < PROMO_2X_END ? base : now < CURVE_END ? Math.round(base * (BONUS_CURVE[amountUsd] ?? 0)) : 0;
  return { base, bonus, total: base + bonus };
}

export function promoInfo(now = Date.now()): { promo: boolean; promoEndsAt: string } {
  return { promo: now < PROMO_2X_END, promoEndsAt: new Date(PROMO_2X_END).toISOString() };
}

// drand (League of Entropy) client: the public randomness beacon that decides
// every draw. One round every 30 seconds on a fixed timetable, so the round
// number for any instant is known in advance but its value is not.
import { fetchWithTimeout } from "./net";

// Default chain ("League of Entropy mainnet"). These never change for a chain,
// so they are constants instead of a network call that could fail mid-draw.
export const DRAND_CHAIN = "8990e7a9aaed2ffed73dbd7092123d6f289930540d7651336225dc172e51b2ce";
export const DRAND_GENESIS = 1595431050; // unix seconds of round 1
export const DRAND_PERIOD = 30; // seconds

// Independent relays of the same beacon: if one is down the draw still happens.
const RELAYS = (process.env.DRAND_URLS || "https://api.drand.sh,https://api2.drand.sh,https://drand.cloudflare.com")
  .split(",").map((u) => u.trim().replace(/\/$/, "")).filter(Boolean);

export interface DrandRound { round: number; randomness: string; }

/** The latest round already emitted at `ms`. */
export function roundAt(ms: number): number {
  const sec = Math.floor(ms / 1000);
  if (sec <= DRAND_GENESIS) return 1;
  return Math.floor((sec - DRAND_GENESIS) / DRAND_PERIOD) + 1;
}

/** The first round emitted strictly AFTER `ms`: its value doesn't exist yet. */
export function roundAfter(ms: number): number {
  return roundAt(ms) + 1;
}

/** When a round is emitted, in epoch ms. */
export function timeOfRound(round: number): number {
  return (DRAND_GENESIS + (round - 1) * DRAND_PERIOD) * 1000;
}

async function sha256HexOfHex(hex: string): Promise<string> {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  const d = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function fromRelay(base: string, round: number): Promise<DrandRound | null> {
  const res = await fetchWithTimeout(`${base}/public/${round}`, {}, 5000);
  if (!res.ok) return null;
  const j = (await res.json()) as { round?: number; randomness?: string; signature?: string };
  if (j.round !== round || !j.signature || !/^[0-9a-f]+$/i.test(j.signature)) return null;
  // On this chain the randomness IS sha256(signature). Checking it catches a
  // truncated or tampered relay response before it decides a prize.
  const derived = await sha256HexOfHex(j.signature);
  if (j.randomness && j.randomness.toLowerCase() !== derived) throw new Error(`drand relay ${base}: randomness mismatch`);
  return { round, randomness: derived };
}

/**
 * Fetch one round. Returns null while the round hasn't been emitted yet or no
 * relay has it; the caller simply tries again. Never throws on network errors.
 */
export async function fetchRound(round: number): Promise<DrandRound | null> {
  if (Date.now() < timeOfRound(round)) return null;
  for (const base of RELAYS) {
    try {
      const r = await fromRelay(base, round);
      if (r) return r;
    } catch (e) {
      console.warn(`drand: ${base} falló en la ronda ${round}:`, (e as Error).message);
    }
  }
  return null;
}

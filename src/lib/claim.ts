// Prize claim codes: short, human-readable, unambiguous (no 0/O/1/I/L). Format
// QORI-XXXX-XXXX. The winner reveals it ONLY to @shoko_cc on Discord to redeem.
import { db } from "../db";
import { randomInt } from "./random";

const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

function randomCode(): string {
  let s = "";
  for (let i = 0; i < 8; i++) s += ALPHABET[randomInt(ALPHABET.length)];
  return `QORI-${s.slice(0, 4)}-${s.slice(4, 8)}`;
}

/** A claim code unique across BOTH winner tables (tickets and bingo share it). */
export async function newClaimCode(): Promise<string> {
  for (let i = 0; i < 12; i++) {
    const code = randomCode();
    const [w, b] = await Promise.all([
      db.winner.findUnique({ where: { claimCode: code }, select: { id: true } }),
      db.bingoWin.findUnique({ where: { claimCode: code }, select: { id: true } }),
    ]);
    if (!w && !b) return code;
  }
  // Astronomically unlikely; fall back to a longer code.
  return `${randomCode()}-${randomCode().slice(5)}`;
}

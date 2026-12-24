// Verify any past draw from the outside, using only what qori publishes and
// drand itself:
//   bun scripts/verify.ts <slug>        one raffle
//   bun scripts/verify.ts --all         every raffle that can be verified
//   API=http://localhost:3000/api bun scripts/verify.ts --all
import { generateShowFor } from "../src/show";
import { hmacSha256Hex, sha256Hex } from "../src/fair";
import { ballOrder, colsToCard, completionIndex } from "../src/lib/bingo";

const API = process.env.API ?? "https://qori.cc/api";
const get = async (url: string): Promise<any> => { const r = await fetch(url); if (!r.ok) throw new Error(`${r.status} ${url}`); return r.json(); };
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

async function verify(slug: string): Promise<Record<string, boolean>> {
  const r = await get(`${API}/raffles/${slug}`), f = r.fairness;
  const { randomness } = await get(`https://api.drand.sh/public/${f.drandRound}`);
  const digest = await hmacSha256Hex(f.serverSeed, `${f.drandRound}:${f.drandValue}:${f.ticketsRoot}`);
  const checks = { semilla: (await sha256Hex(f.serverSeed)) === f.commitment, drand: randomness === f.drandValue, lista: false, resultado: false };
  if (r.kind === "BINGO") {
    const a = await get(`${API}/raffles/${slug}/bingo/audit`), balls = ballOrder(digest);
    checks.lista = (await sha256Hex(a.cards.map((c: any) => `${c.seq}:${c.key}:${c.ownerId}`).join("|"))) === f.ticketsRoot;
    const done = a.cards.map((c: any) => completionIndex(colsToCard(c.cols), balls)), first = Math.min(...done);
    checks.resultado = same(a.cards.filter((_: any, i: number) => done[i] === first).map((c: any) => c.seq), a.cards.filter((c: any) => c.won).map((c: any) => c.seq));
  } else {
    const { participants: p } = await get(`${API}/raffles/${slug}/show`);
    checks.lista = (await sha256Hex(p.map((x: any) => `${x.number}:${x.ownerId ?? ""}`).join("|"))) === f.ticketsRoot;
    const show = generateShowFor(f.showVersion, { digest, ticketCount: p.length, winnersCount: r.winnersCount, games: r.games, finale: r.finale });
    checks.resultado = same(show.winners.map((i) => p[i].number), r.winners.map((w: any) => w.ticketNumber));
  }
  return checks;
}

const arg = process.argv[2];
if (!arg) { console.log("uso: bun scripts/verify.ts <slug> | --all"); process.exit(2); }
const slugs: string[] = arg === "--all" ? (await get(`${API}/raffles`)).filter((r: any) => r.status === "DRAWN" && !r.legacy).map((r: any) => r.slug) : [arg];
let bad = 0;
for (const slug of slugs) {
  try {
    const c = await verify(slug), ok = Object.values(c).every(Boolean);
    if (!ok) bad++;
    console.log(ok ? "correcto  " : "NO CUADRA ", slug, ok ? "" : JSON.stringify(c));
  } catch (e) { bad++; console.log("error     ", slug, (e as Error).message); }
}
console.log(`\n${slugs.length - bad} de ${slugs.length} correctos`);
process.exit(bad ? 1 : 0);

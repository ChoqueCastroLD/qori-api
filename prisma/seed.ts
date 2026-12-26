// Development data: people, and one raffle in every state the site can show.
// WIPES the database first, so it refuses to run anywhere that looks real.
//
//   DATABASE_URL=postgresql://qori:qori@127.0.0.1:55432/qori bun prisma/seed.ts
//
// Sign in as admin@gmail.com / demo@gmail.com. The password is printed at the
// end (set SEED_PASSWORD to choose it).
import type { GameType } from "@prisma/client";
import { db } from "../src/db";
import { createCommitment } from "../src/fair";
import { hashPassword } from "../src/lib/auth";
import { applyLedgerStandalone } from "../src/lib/wallet";
import { executeDraw, freezeRaffle, refundRaffle } from "../src/lib/draw";
import { freshCards } from "../src/routes/bingo";
import { pickMany, randomInt } from "../src/lib/random";
import { SHOW_VERSION } from "../src/show";

const url = process.env.DATABASE_URL ?? "";
if (process.env.NODE_ENV === "production" || !/@(127\.0\.0\.1|localhost)[:/]/.test(url)) {
  console.error("El seed borra todo: solo corre contra una base local.");
  process.exit(1);
}

const HOUR = 3600_000, DAY = 24 * HOUR;
const R2 = "https://r2.qori.cc/raffles";
const IMAGES = (process.env.SEED_IMAGES ?? "").split(",").filter(Boolean);
const image = (i: number) => IMAGES[i % Math.max(1, IMAGES.length)] ?? `${R2}/placeholder.png`;
const NAMES = ["Luz Marina", "Marco", "Valeria P.", "Andrés", "Camila", "Diego_7", "Fernanda", "Rosa", "Kevin", "Dani", "Paula", "Jhon", "Milagros", "Renzo", "Lucía", "Piero", "Ariana", "Gustavo", "Brenda", "Alex", "Yesenia", "César", "Fabiola", "Ronald", "Karla", "Mateo", "Nicole", "Hugo", "Tania", "Omar", "Sofía", "Iván", "Majo", "Bruno", "Elena", "Rodrigo", "Pilar", "Tomás", "Wendy", "Julio"];
const LINES = ["vamos con todo", "me faltan 3", "suerte a todos", "qué nervios", "primera vez que juego", "ese número es mío", "ya casi", "buen premio esta vez", "saludos desde Arequipa", "a ver si ahora sí"];

const tables = await db.$queryRaw<{ t: string }[]>`SELECT tablename AS t FROM pg_tables WHERE schemaname='public' AND tablename <> '_prisma_migrations'`;
await db.$executeRawUnsafe(`TRUNCATE ${tables.map((x) => `"${x.t}"`).join(",")} CASCADE`);

const password = process.env.SEED_PASSWORD ?? `qori-${randomInt(900000) + 100000}`;
const passwordHash = await hashPassword(password);
const person = (email: string, nickname: string, over: object = {}) => db.user.create({
  data: { email, nickname, name: nickname, emailVerified: new Date(), country: "PE", referralCode: `DEV${email.replace(/\W/g, "").slice(0, 10).toUpperCase()}`, createdAt: new Date(Date.now() - randomInt(90) * DAY), ...over },
});
const admin = await person("admin@gmail.com", "Shoko", { role: "ADMIN", passwordHash, username: "shokocc" });
const demo = await person("demo@gmail.com", "Demo", { passwordHash, username: "demo" });
const people = await Promise.all(NAMES.map((n, i) => person(`p${i}@gmail.com`, n, { username: i % 3 === 0 ? `user_${i}` : null, avatarUrl: i % 4 === 0 ? null : `https://i.pravatar.cc/150?img=${(i % 70) + 1}` })));
for (const [i, u] of [admin, demo, ...people].entries()) await applyLedgerStandalone({ userId: u.id, amount: 150 + randomInt(300), type: "ADJUSTMENT", memo: "Saldo inicial de prueba" }).then(() => i);
for (const u of [demo, ...people.slice(0, 12)]) await db.topUp.create({ data: { userId: u.id, amountUsd: 1000, lingotes: 100, method: "PAYPAL", status: "PAID", confirmedAt: new Date(), grossAmount: 1000, feeAmount: 85, netAmount: 915, chargeCurrency: "USD", providerRef: "DEVORDER" } });

// Some of them come from Capibara Traductor, and so does the demo account. (How each looks there: its stand-in in the local tests.)
await db.oAuthAccount.createMany({ data: [demo, ...people.slice(0, 24)].map((u, i) => ({ provider: "capibara", providerAccountId: String(100 + i), userId: u.id, handle: `lector-${i}` })) });

let img = 0;
async function raffle(slug: string, title: string, over: any = {}) {
  const { serverSeed, commitment } = await createCommitment();
  return db.raffle.create({
    data: {
      slug, title, description: `Premio: ${title}.\n\nSe entrega dentro de las 48 horas siguientes al sorteo. El envío está incluido.`, images: [image(img++)],
      prizeValue: 5000, ticketPrice: 5, totalTickets: 100, minTickets: 10, games: ["ROCKETS", "BOMBS", "ROULETTE"] as GameType[], finale: "ROULETTE",
      showVersion: SHOW_VERSION, commitment, serverSeed, entropySource: "drand: la primera ronda publicada después de cerrar la lista de participantes", fairVersion: 2,
      status: "OPEN", opensAt: new Date(Date.now() - 2 * DAY), closesAt: new Date(Date.now() + 2 * DAY), ...over,
    },
  });
}
const bingo = (slug: string, title: string, over: any = {}) => raffle(slug, title, { kind: "BINGO", games: [], finale: null, showVersion: null, bingoIntervalSec: 10, ...over });

async function enter(r: Awaited<ReturnType<typeof raffle>>, buyers: typeof people, each: () => number) {
  const free = Array.from({ length: r.totalTickets }, (_, i) => i + 1);
  let seq = 0; const keys = new Set<string>();
  for (const u of buyers) {
    const quantity = Math.min(each(), free.length);
    if (!quantity) break;
    const cost = quantity * r.ticketPrice;
    const order = await db.order.create({ data: { raffleId: r.id, userId: u.id, quantity, costLingotes: cost, bonusLingotes: r.ticketPrice ? quantity : 0 } });
    if (cost) await applyLedgerStandalone({ userId: u.id, amount: -cost, type: "TICKET_SPEND", refType: "order", refId: order.id, memo: `${quantity} de ${r.title}` });
    const comment = randomInt(2) ? LINES[randomInt(LINES.length)] : null;
    const numbers = pickMany(free, quantity);
    numbers.forEach((n) => free.splice(free.indexOf(n), 1));
    if (r.kind === "BINGO") await db.bingoCard.createMany({ data: freshCards(quantity, keys).map((c) => ({ raffleId: r.id, ownerId: u.id, orderId: order.id, seq: ++seq, cols: c.cols as any, key: c.key, comment })) });
    else await db.ticket.createMany({ data: numbers.map((number) => ({ raffleId: r.id, number, ownerId: u.id, orderId: order.id, comment })) });
  }
  for (const u of pickMany(buyers, 9)) await db.chatMessage.create({ data: { raffleId: r.id, userId: u.id, nickname: u.nickname!, avatarUrl: u.avatarUrl, text: LINES[randomInt(LINES.length)] } });
}
const upTo = (n: number) => () => 1 + randomInt(n);

// --- open
await enter(await raffle("ps5-slim", "PlayStation 5 Slim", { prizeValue: 55000, totalTickets: 300, minTickets: 100 }), people, upTo(4));
await enter(await bingo("bingo-de-reyes", "Bingo de Reyes", { prizeValue: 5000, ticketPrice: 2, totalTickets: 200, maxTicketsPerUser: 10, closesAt: new Date(Date.now() + 6 * HOUR) }), people.slice(0, 26), upTo(3));
await enter(await raffle("25-dolares-gratis", "25 dólares en PayPal", { prizeValue: 2500, ticketPrice: 0, totalTickets: 100, maxTicketsPerUser: 3, closesAt: new Date(Date.now() + 26 * HOUR) }), people.slice(5, 38), upTo(3));
await enter(await raffle("suertudos-nintendo", "Nintendo Switch OLED", { prizeValue: 35000, ticketPrice: 10, totalTickets: 80, paidOnly: true, closesAt: new Date(Date.now() + 5 * DAY) }), people.slice(0, 11), upTo(4));
await raffle("borrador-iphone", "iPhone 17 (borrador)", { status: "DRAFT", prizeValue: 120000 });
await enter(await raffle("pausado", "Audífonos Sony", { blocked: true, blockReason: "Estamos confirmando el stock del premio" }), people.slice(0, 5), upTo(2));

// --- finished: sealed together, so one drand round (up to 30 s) decides all
const past = [
  [await raffle("gta-6", "GTA 6 Ultimate Edition", { prizeValue: 10000, totalTickets: 150 }), people, upTo(4)],
  [await raffle("tres-ganadores", "Tres premios de 9 dólares", { prizeValue: 2700, winnersCount: 3, ticketPrice: 0, totalTickets: 200 }), people.slice(0, 14), () => 1],
  [await raffle("mini", "Gift card de 10 dólares", { prizeValue: 1000, minTickets: 1 }), people.slice(0, 7), () => 1],
  [await raffle("diez-ganadores", "Diez ganadores", { prizeValue: 1000, winnersCount: 10, ticketPrice: 0, totalTickets: 500 }), people, upTo(3)],
  [await bingo("bingo-navidad", "Bingo Navideño", { prizeValue: 5000, ticketPrice: 0, totalTickets: 100 }), [...people.slice(0, 34), demo], () => 1],
  [await bingo("bingo-halloween", "Bingo Halloween", { prizeValue: 2500, ticketPrice: 2, totalTickets: 300 }), people.slice(0, 20), upTo(6)],
] as const;
for (const [r, who, n] of past) { await enter(r, who as any, n); const f = await freezeRaffle(r.id, { manual: true }); if (!f.ok) throw new Error(`${r.slug}: ${f.reason}`); }
process.stdout.write("Esperando la ronda de drand");
const waiting = new Set(past.map(([r]) => r));
while (waiting.size) {
  for (const r of waiting) if (await executeDraw(r.id)) waiting.delete(r);
  if (waiting.size) { process.stdout.write("."); await Bun.sleep(2000); }
}
let ago = 1;
for (const [r] of past) {
  const at = new Date(Date.now() - ago++ * 6 * DAY);
  await db.raffle.update({ where: { id: r.id }, data: { drawnAt: at, closesAt: at } });
  if (r.kind === "BINGO") {
    const g = await db.bingoGame.findUniqueOrThrow({ where: { raffleId: r.id } });
    await db.bingoGame.update({ where: { id: g.id }, data: { startsAt: at, endsAt: new Date(at.getTime() + g.endsAt!.getTime() - g.startsAt.getTime()) } });
  } else {
    const s = await db.drawShow.findUniqueOrThrow({ where: { raffleId: r.id } });
    await db.drawShow.update({ where: { id: s.id }, data: { startsAt: at, endsAt: new Date(at.getTime() + s.endsAt!.getTime() - s.startsAt.getTime()) } });
  }
  await db.notificationLog.create({ data: { raffleId: r.id, kind: "results" } });
}

// --- cancelled and historic
const c = await raffle("cancelado", "Laptop gamer", { prizeValue: 90000, minTickets: 80, closesAt: new Date(Date.now() - 3 * DAY) });
await enter(c, people.slice(0, 8), upTo(2));
await refundRaffle(c.id);
await db.notificationLog.create({ data: { raffleId: c.id, kind: "cancelled" } });
const old = await raffle("historico", "10 dólares en PayPal (2025)", { legacy: true, commitment: "", serverSeed: null, status: "DRAWN", prizeValue: 1000, ticketPrice: 0, drawnAt: new Date(Date.now() - 200 * DAY), closesAt: new Date(Date.now() - 200 * DAY), games: [], finale: null });
await db.winner.create({ data: { raffleId: old.id, ticketId: (await db.ticket.create({ data: { raffleId: old.id, number: 8 } })).id, name: "pepejajas", position: 1 } });

console.log(`\nListo: ${await db.user.count()} usuarios, ${await db.raffle.count()} sorteos.\nadmin@gmail.com / demo@gmail.com, contraseña: ${password}`);
await db.$disconnect();

// How each person chose to be seen: the plan they have in Capibara Traductor and
// the frame, lettering, effect, scene and colour they picked there. We keep a
// copy next to the linked account, so a page never waits for Capibara, and renew
// it behind when it gets old: a new frame there shows here some minutes later.
import { Prisma } from "@prisma/client";
import { db } from "../db";
import { askCapibara, CAPIBARA, capibaraOn, capibaraPhoto } from "./capibara";

export interface Look {
  /** A plan they pay for (or were given). Null: only something they won, like a season's frame. */
  plan: "plus" | "pro" | "ultra" | null;
  /** Months with a plan. */
  months: number;
  /** Frame of a season they took part in: "navidad-2026". */
  season?: string;
  /** What they chose. Names from Capibara's own catalogue: the site knows how each is drawn. */
  font?: string; effect?: string; frame?: string; scene?: string; accent?: string; theme?: string;
  /** Their profile picture, when it moves. */
  photo?: string;
}

const NAME = /^[a-z0-9][a-z0-9-]{1,31}$/, COLOUR = /^#[0-9a-f]{6}$/i;
const PLANS = new Set(["plus", "pro", "ultra"]);

/** Their answer, in our words. Nothing gets through that isn't a plain name, a colour or one of their pictures. */
export function lookOf(raw: unknown): Look | null {
  if (!raw || typeof raw !== "object") return null;
  const a = raw as Record<string, unknown>, e = (a.estilo && typeof a.estilo === "object" ? a.estilo : {}) as Record<string, unknown>;
  const name = (v: unknown) => (typeof v === "string" && NAME.test(v) ? v : undefined);
  const plan = PLANS.has(a.nivel as string) ? (a.nivel as Look["plan"]) : null, season = name(a.marco);
  if (!plan && !season) return null;
  const chosen = {
    season, font: name(e.letra), effect: name(e.efecto), frame: name(e.marco), scene: name(e.placa), theme: name(e.tema),
    accent: name(e.acento) ?? (typeof e.acento === "string" && COLOUR.test(e.acento) ? e.acento.toLowerCase() : undefined),
    photo: capibaraPhoto(a.foto) ?? undefined,
  };
  const months = Number.isSafeInteger(a.meses) ? Math.max(0, a.meses as number) : 0;
  return { plan, months, ...Object.fromEntries(Object.entries(chosen).filter(([, v]) => v)) };
}

const FRESH_MS = 10 * 60_000, QUIET_MS = 60_000, BATCH = 200;
const asking = new Set<string>();
let quietUntil = 0;

interface Row { providerAccountId: string; look: Prisma.JsonValue; }
/** To compare two looks: the database gives the keys back in another order. */
const inOrder = (look: unknown): string => JSON.stringify(Object.entries(look ?? {}).sort());
/** Ask for these accounts again and keep what changed. Never throws. */
async function renew(rows: Row[], ms?: number): Promise<void> {
  const due = rows.filter((r) => !asking.has(r.providerAccountId)).slice(0, BATCH);
  if (!due.length || Date.now() < quietUntil) return;
  const ids = due.map((r) => r.providerAccountId);
  for (const id of ids) asking.add(id);
  try {
    const { cuentas } = await askCapibara<{ cuentas: Record<string, unknown> }>("cuentas", { ids: ids.map(Number) }, ms);
    const changed = due.map((r) => ({ id: r.providerAccountId, was: r.look, look: lookOf(cuentas?.[r.providerAccountId]) })).filter((x) => inOrder(x.was) !== inOrder(x.look));
    await db.$transaction([
      db.oAuthAccount.updateMany({ where: { provider: CAPIBARA, providerAccountId: { in: ids } }, data: { lookAt: new Date() } }),
      ...changed.map((x) => db.oAuthAccount.updateMany({ where: { provider: CAPIBARA, providerAccountId: x.id }, data: { look: (x.look as unknown as Prisma.InputJsonValue) ?? Prisma.DbNull } })),
    ]);
  } catch (e) {
    quietUntil = Date.now() + QUIET_MS; // it's down: everybody keeps the look they had
    console.warn("looks:", (e as Error).message);
  } finally { for (const id of ids) asking.delete(id); }
}

/** The look of each of these people; whoever has none isn't in it. */
export async function looksOf(userIds: (string | null | undefined)[]): Promise<Map<string, Look>> {
  const ids = [...new Set(userIds.filter((id): id is string => !!id))];
  if (!ids.length || !capibaraOn()) return new Map();
  const rows = await db.oAuthAccount.findMany({ where: { provider: CAPIBARA, userId: { in: ids } }, select: { userId: true, providerAccountId: true, look: true, lookAt: true } });
  const old = rows.filter((r) => Date.now() - (r.lookAt?.getTime() ?? 0) > FRESH_MS);
  if (old.length) void renew(old);
  return new Map(rows.flatMap((r) => (r.look ? [[r.userId, r.look as unknown as Look] as const] : [])));
}

/** Somebody just linked their account, or is looking at it: ask now, without making them wait much. */
export async function renewLook(userId: string, olderThanMs = 0): Promise<void> {
  const row = await db.oAuthAccount.findFirst({ where: { provider: CAPIBARA, userId }, select: { providerAccountId: true, look: true, lookAt: true } });
  if (row && Date.now() - (row.lookAt?.getTime() ?? 0) > olderThanMs) await renew([row], 2500);
}

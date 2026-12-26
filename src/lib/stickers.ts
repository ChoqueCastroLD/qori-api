// CapiChan's stickers, for the chat of a raffle. Some are everybody's; others come
// with a plan in Capibara Traductor, a season, or are earned there. Which ones
// there are, their names and who has each is Capibara's business: here they are
// only shown and sent.
import { db } from "../db";
import { askCapibara, CAPIBARA, capibaraOn } from "./capibara";
import { memoBy } from "./memo";

export interface Sticker {
  /** Folder and name of its drawing: "capi-v1/reir". */
  id: string;
  name: string; mine: boolean;
  /** The ones that are earned: what has to be done, and how far along they are. */
  what?: string; done?: number; goal?: number;
}
export interface StickerGroup { id: string; name: string; /** How they are got. */ how: "libre" | "plan" | "temporada" | "regalo" | "logro"; stickers: Sticker[]; }

const HOW = new Set(["libre", "plan", "temporada", "regalo", "logro"]);
/** CapiChan's own drawings. The ones each scan uploads for its followers stay in Capibara. */
const DRAWING = /^https:\/\/r2\.capibaratraductor\.com\/stickers\/(capi-[a-z0-9-]{1,40}\/[a-z0-9-]{1,40})\.webp$/;

interface Theirs { id: string; como: string; nombre: string; stickers: { url: string; nombre: string; mio: boolean; que?: string; lleva?: number; meta?: number }[]; }
/** What the owner of that Capibara account has ("": somebody without one). */
const groupsOf = memoBy<StickerGroup[]>(3 * 60_000, async (account) => {
  const { grupos } = await askCapibara<{ grupos: Theirs[] }>("stickers", { idioma: "es", ...(account ? { id: Number(account) } : {}) }, 5000);
  return grupos.filter((g) => HOW.has(g.como)).map((g) => ({
    id: g.id, name: g.nombre, how: g.como as StickerGroup["how"],
    stickers: g.stickers.flatMap((s): Sticker[] => {
      const id = DRAWING.exec(s.url)?.[1];
      return id ? [{ id, name: s.nombre, mine: s.mio === true, ...(s.que ? { what: s.que, done: s.lleva, goal: s.meta } : {}) }] : [];
    }),
  })).filter((g) => g.stickers.length);
});
export const forgetStickers = (): void => groupsOf.clear();

export async function stickersOf(userId: string): Promise<{ linked: boolean; groups: StickerGroup[] }> {
  if (!capibaraOn()) return { linked: false, groups: [] };
  const link = await db.oAuthAccount.findFirst({ where: { provider: CAPIBARA, userId }, select: { providerAccountId: true } });
  return { linked: !!link, groups: await groupsOf(link?.providerAccountId ?? "") };
}
/** That sticker, if it's theirs to send. */
export async function ownSticker(userId: string, id: string): Promise<Sticker | null> {
  return (await stickersOf(userId)).groups.flatMap((g) => g.stickers).find((s) => s.id === id && s.mine) ?? null;
}

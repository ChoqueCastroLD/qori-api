import { Elysia, t } from "elysia";
import { db } from "../db";
import { withUser } from "./auth";
import { suertudoSet, isSuertudo } from "../lib/suertudo";
import { looksOf } from "../lib/looks";
import { capibaraOn } from "../lib/capibara";
import { ownSticker, stickersOf } from "../lib/stickers";
import { limited, LIMITS } from "../lib/rateLimit";
import { publishChat } from "../lib/liveRaffles";
import { memoBy } from "../lib/memo";
import { cleanText, hasForeignLink, maskOffensive } from "../lib/chatFilter";
import { revealEndsAt } from "../lib/raffleView";

const CHAT_GRACE_MS = 5 * 60 * 1000; // the chat stays open 5 min after the reveal
const CHAT_GAP: { max: number; windowMs: number } = { max: 1, windowMs: 1500 };

const CHAT_RAFFLE = {
  id: true, slug: true, status: true, drawnAt: true, kind: true, legacy: true, updatedAt: true, ticketPrice: true,
  bingoGame: { select: { endsAt: true } }, show: { select: { startsAt: true, endsAt: true } },
} as const;

type ChatRaffle = {
  kind: string; status: string; drawnAt: Date | null; legacy: boolean; updatedAt: Date;
  bingoGame: { endsAt: Date | null } | null; show: { startsAt: Date; endsAt: Date | null } | null;
};

/** When the chat turns read-only: 5 min after the result is known (or after the
 * cancellation). Null while the raffle is still going. */
function chatClosesAt(r: ChatRaffle): Date | null {
  const base = r.status === "CANCELLED" ? r.updatedAt : r.status === "DRAWN" ? revealEndsAt(r) ?? r.drawnAt : null;
  return base ? new Date(base.getTime() + CHAT_GRACE_MS) : null;
}

/** While a paid raffle is on sale nobody is told how many tickets others hold,
 * only that they have some: a single 0 stands for "yes". */
const tellNumbers = (r: { status: string; ticketPrice: number }, numbers: number[]): number[] =>
  r.ticketPrice > 0 && (r.status === "OPEN" || r.status === "CLOSED") && numbers.length ? [0] : numbers;

const PUBLIC_MESSAGE = { id: true, userId: true, nickname: true, avatarUrl: true, text: true, sticker: true, ticketNumbers: true, createdAt: true } as const;

async function history(slug: string, since: Date | null) {
  const raffle = await db.raffle.findUnique({ where: { slug }, select: CHAT_RAFFLE });
  if (!raffle || raffle.status === "DRAFT") return null;
  const closesAt = chatClosesAt(raffle);
  const messages = await db.chatMessage.findMany({
    where: { raffleId: raffle.id, ...(since ? { createdAt: { gt: since } } : {}) },
    orderBy: { createdAt: "desc" },
    take: closesAt && Date.now() > closesAt.getTime() ? 500 : 100, // replays are watched with the whole conversation
    select: PUBLIC_MESSAGE,
  });
  const ids = messages.map((m) => m.userId), [lucky, looks] = await Promise.all([suertudoSet(ids), looksOf(ids)]);
  // Masked when it was sent, too, but some are older than today's filter and
  // replays bring them back in full view.
  return { messages: messages.reverse().map((m) => ({ ...m, text: maskOffensive(m.text), sticker: (capibaraOn() && m.sticker) || undefined /* off: its name says it in words */, ticketNumbers: tellNumbers(raffle, m.ticketNumbers), suertudo: !!m.userId && lucky.has(m.userId), look: looks.get(m.userId ?? "") })), closesAt };
}
/** What everybody asks for on the way in. Forgotten on every new message, so
 * nobody comes in without the one that was sent a moment before. */
const lately = memoBy(1000, (slug) => history(slug, null));
export const forgetChat = (): void => lately.clear();

/** Reading needs no account: registered before the session, like the raffles. */
export const publicChat = new Elysia({ name: "public-chat" })
  // Recent messages, or only those after a timestamp (reconnects).
  .get(
    "/raffles/:slug/chat",
    async ({ params, query, set }) => {
      const after = query.after ? new Date(query.after) : null;
      const since = after && !Number.isNaN(after.getTime()) ? after : null;
      const h = since ? await history(params.slug, since) : await lately(params.slug);
      if (!h) { set.status = 404; return { messages: [], closesAt: null, closed: true }; }
      return { messages: h.messages, closesAt: h.closesAt?.toISOString() ?? null, closed: !!h.closesAt && Date.now() > h.closesAt.getTime() };
    },
    { query: t.Object({ after: t.Optional(t.String({ maxLength: 40 })) }) },
  );

export const chat = new Elysia({ name: "chat" })
  .use(withUser)
  // Post a message (auth required). Everyone in the room gets it over the socket.
  .post(
    "/raffles/:slug/chat",
    async ({ params, body, user, set }) => {
      if (!user) { set.status = 401; return { error: "unauthenticated" }; }
      if (user.canChat === false) { set.status = 403; return { error: "chat_disabled" }; }
      const raffle = await db.raffle.findUnique({ where: { slug: params.slug }, select: CHAT_RAFFLE });
      if (!raffle || raffle.status === "DRAFT") { set.status = 404; return { error: "not_found" }; }
      const closesAt = chatClosesAt(raffle);
      if (closesAt && Date.now() > closesAt.getTime()) { set.status = 403; return { error: "chat_closed" }; }
      const sticker = body.sticker ? await ownSticker(user.id, body.sticker).catch(() => null) : null;
      if (body.sticker && !sticker) { set.status = 403; return { error: "not_your_sticker" }; }
      const text = sticker?.name ?? cleanText(body.text ?? "").slice(0, 300);
      if (!text) { set.status = 422; return { error: "empty" }; }
      if (!sticker && user.role !== "ADMIN" && hasForeignLink(text)) { set.status = 422; return { error: "no_links" }; }
      if (limited(`chat:${user.id}`, CHAT_GAP) || limited(`chatm:${user.id}`, LIMITS.chatPerUser)) { set.status = 429; return { error: "too_fast" }; }
      // Snapshot of the sender's tickets, for the alive/out badge in the show.
      const mine = raffle.kind === "SHOW"
        ? await db.ticket.findMany({ where: { raffleId: raffle.id, ownerId: user.id }, select: { number: true } })
        : [];
      const msg = await db.chatMessage.create({
        data: {
          raffleId: raffle.id,
          userId: user.id,
          nickname: cleanText(user.nickname || user.name || "") || "Anónimo",
          avatarUrl: user.avatarUrl,
          text: maskOffensive(text),
          sticker: sticker?.id,
          ticketNumbers: mine.map((x) => x.number),
        },
        select: PUBLIC_MESSAGE,
      });
      const [suertudo, looks] = await Promise.all([isSuertudo(user.id), looksOf([user.id])]);
      const message = { ...msg, ticketNumbers: tellNumbers(raffle, msg.ticketNumbers), suertudo, look: looks.get(user.id) };
      forgetChat();
      publishChat(raffle.slug, message);
      return { message };
    },
    { body: t.Object({ text: t.Optional(t.String({ minLength: 1, maxLength: 600 })), sticker: t.Optional(t.String({ maxLength: 90 })) }) },
  )
  // The stickers there are and which ones are theirs, for the picker.
  .get("/me/stickers", async ({ user, set }) => {
    if (!user) { set.status = 401; return { error: "unauthenticated" }; }
    set.headers["cache-control"] = "no-store";
    try { return { on: capibaraOn(), ...(await stickersOf(user.id)) }; } catch { set.status = 503; return { error: "unavailable" }; }
  });

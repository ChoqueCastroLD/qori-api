import { Elysia, t } from "elysia";
import { db } from "../db";
import { withUser } from "./auth";
import { suertudoSet, isSuertudo } from "../lib/suertudo";
import { limited, LIMITS } from "../lib/rateLimit";
import { publishChat } from "../lib/liveRaffles";
import { cleanText, hasForeignLink, maskOffensive } from "../lib/chatFilter";
import { revealEndsAt } from "../lib/raffleView";

const CHAT_GRACE_MS = 5 * 60 * 1000; // the chat stays open 5 min after the reveal
const CHAT_GAP: { max: number; windowMs: number } = { max: 1, windowMs: 1500 };

const CHAT_RAFFLE = {
  id: true, slug: true, status: true, drawnAt: true, kind: true, legacy: true, updatedAt: true,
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

const PUBLIC_MESSAGE = { id: true, userId: true, nickname: true, avatarUrl: true, text: true, ticketNumbers: true, createdAt: true } as const;

export const chat = new Elysia({ name: "chat" })
  .use(withUser)
  // Recent messages, or only those after a timestamp (reconnects).
  .get(
    "/raffles/:slug/chat",
    async ({ params, query, set }) => {
      const raffle = await db.raffle.findUnique({ where: { slug: params.slug }, select: CHAT_RAFFLE });
      if (!raffle || raffle.status === "DRAFT") { set.status = 404; return { messages: [], closesAt: null, closed: true }; }
      const after = query.after ? new Date(query.after) : null;
      const since = after && !Number.isNaN(after.getTime()) ? after : null;
      const messages = await db.chatMessage.findMany({
        where: { raffleId: raffle.id, ...(since ? { createdAt: { gt: since } } : {}) },
        orderBy: { createdAt: "desc" },
        take: 100,
        select: PUBLIC_MESSAGE,
      });
      const closesAt = chatClosesAt(raffle);
      const lucky = await suertudoSet(messages.map((m) => m.userId));
      return {
        messages: messages.reverse().map((m) => ({ ...m, suertudo: !!m.userId && lucky.has(m.userId) })),
        closesAt: closesAt ? closesAt.toISOString() : null,
        closed: !!closesAt && Date.now() > closesAt.getTime(),
      };
    },
    { query: t.Object({ after: t.Optional(t.String({ maxLength: 40 })) }) },
  )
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
      const text = cleanText(body.text).slice(0, 300);
      if (!text) { set.status = 422; return { error: "empty" }; }
      if (user.role !== "ADMIN" && hasForeignLink(text)) { set.status = 422; return { error: "no_links" }; }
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
          ticketNumbers: mine.map((x) => x.number),
        },
        select: PUBLIC_MESSAGE,
      });
      const message = { ...msg, suertudo: await isSuertudo(user.id) };
      publishChat(raffle.slug, message);
      return { message };
    },
    { body: t.Object({ text: t.String({ minLength: 1, maxLength: 600 }) }) },
  );

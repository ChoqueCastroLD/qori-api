// WebSocket endpoint. Its own path because /raffles/:slug would swallow it.
import { Elysia, t } from "elysia";
import { addClient, clientOf, joinRoom, publishReaction, removeClient, type RawSocket } from "../lib/liveRaffles";
import { castGuess, isLetter } from "../lib/guess";
import { limited, LIMITS } from "../lib/rateLimit";
import { withUser } from "./auth";

const WEB_ORIGIN = process.env.WEB_ORIGIN || "http://localhost:4321";
/** The only reactions the room can send (the picker in the bingo chat). */
export const REACTIONS = ["🎉", "🔥", "🍀", "😂", "😱", "👏", "💚", "🤞"];

export const live = new Elysia({ name: "live" }).use(withUser).ws("/live", {
  body: t.Object({
    t: t.Union([t.Literal("join"), t.Literal("react"), t.Literal("guess"), t.Literal("ping")]),
    slug: t.Optional(t.String({ maxLength: 120 })),
    emoji: t.Optional(t.String({ maxLength: 8 })),
    /** Who the emoji is thrown at. */
    to: t.Optional(t.String({ maxLength: 40, pattern: "^[A-Za-z0-9_-]+$" })),
    letter: t.Optional(t.String({ maxLength: 1 })),
  }),
  maxPayloadLength: 1024,
  idleTimeout: 120,
  open(ws) {
    const raw = ws.raw as unknown as RawSocket;
    // Browsers always send Origin: refuse other sites riding on our cookies.
    const origin = ws.data.request.headers.get("origin");
    if (origin && origin !== WEB_ORIGIN) return raw.close(1008, "origin");
    if (!addClient(raw, ws.data.user ?? null)) raw.close(1013, "busy");
  },
  message(ws, msg) {
    const raw = ws.raw as unknown as RawSocket;
    const client = clientOf(raw);
    if (!client) return;
    if (msg.t === "join" && msg.slug) return joinRoom(raw, msg.slug);
    if (msg.t === "react" && msg.emoji && client.room && client.userId && REACTIONS.includes(msg.emoji)) {
      if (!limited(`react:${client.userId}`, LIMITS.reactPerUser)) publishReaction(client.room, msg.emoji, client.userId, client.muted ? null : msg.to ?? null);
    }
    // Everybody can guess, with or without an account.
    if (msg.t === "guess" && client.room && isLetter(msg.letter)) {
      const key = client.userId ?? `visitor:${client.id}`;
      if (!limited(`guess:${key}`, LIMITS.guessPerUser)) void castGuess(client.room, { key, userId: client.userId, name: client.name }, msg.letter).catch((e) => console.error("guess", e));
    }
  },
  close(ws) { removeClient(ws.raw as unknown as RawSocket); },
});
